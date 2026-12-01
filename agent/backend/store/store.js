import pg from 'pg';
import { migrateTasks, taskStore, terminalSql } from './task-store.js';
import { listenTaskChanges } from '../task-stream.js';
import { migratePoints, readPointCatalog } from './point-store.js';
import { migrateSemanticVectors } from './vector-store.js';
import { createMemoryStore, migrateMemoryTables } from './memory-store.js';

export async function openStore(connectionString, { demo = true, baseCatalog } = {}) {
  const pool = new pg.Pool({
    connectionString, connectionTimeoutMillis: 5000, statement_timeout: 10000,
    lock_timeout: 3000, query_timeout: 15000
  });
  pool.on('error', error => console.error('PostgreSQL idle connection:', error.code ?? error.name));
  try {
    await transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock(93147712)');
      const { rows: [existing] } = await db.query("SELECT to_regclass('inspection_chats') IS NOT NULL AS legacy");
      await db.query(`CREATE TABLE IF NOT EXISTS inspection_runtime (
        singleton boolean PRIMARY KEY CHECK (singleton), environment text NOT NULL CHECK (environment IN ('demo','live'))
      )`);
      const environment = demo ? 'demo' : 'live';
      await db.query('INSERT INTO inspection_runtime VALUES (true,$1) ON CONFLICT DO NOTHING',
        [existing.legacy ? 'demo' : environment]);
      const { rows: [owner] } = await db.query('SELECT environment FROM inspection_runtime WHERE singleton');
      if (owner.environment !== environment) throw new Error('数据库环境不匹配。请为正式网关和本地模拟分别配置独立 PostgreSQL 数据库。');
      await db.query(`
      CREATE TABLE IF NOT EXISTS inspection_chats (
        id text PRIMARY KEY, device_id text NOT NULL, state jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS inspection_chat_messages (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        chat_id text NOT NULL REFERENCES inspection_chats(id),
        role text NOT NULL, body jsonb NOT NULL, created_at timestamptz DEFAULT now()
      );
      ALTER TABLE inspection_chat_messages ADD COLUMN IF NOT EXISTS created_at timestamptz;
      ALTER TABLE inspection_chat_messages ALTER COLUMN created_at SET DEFAULT now();
      ALTER TABLE inspection_chats ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
      ALTER TABLE inspection_chats ADD COLUMN IF NOT EXISTS archived_at timestamptz;
      CREATE INDEX IF NOT EXISTS inspection_chat_messages_chat_id ON inspection_chat_messages(chat_id, id);
      ALTER TABLE inspection_chat_messages ADD COLUMN IF NOT EXISTS turn_id text;
      CREATE UNIQUE INDEX IF NOT EXISTS inspection_chat_messages_turn_role
        ON inspection_chat_messages(chat_id, turn_id, role) WHERE turn_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS inspection_task_operations (
        confirmation_id text PRIMARY KEY,
        chat_id text NOT NULL REFERENCES inspection_chats(id),
        device_id text NOT NULL,
        record jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS inspection_requests (
        chat_id text NOT NULL REFERENCES inspection_chats(id), client_request_id text NOT NULL,
        record jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY(chat_id, client_request_id)
      );
      CREATE INDEX IF NOT EXISTS inspection_requests_latest ON inspection_requests(chat_id,updated_at DESC);
      `);
      await migrateTasks(db);
      await migratePoints(db, demo);
      await migrateSemanticVectors(db);
      await migrateMemoryTables(db);
    });
  } catch (error) {
    await pool.end();
    throw error;
  }

  const memory = createMemoryStore(pool);
  const tasks = taskStore(pool, transaction);
  const listener = listenTaskChanges(connectionString);
  const chatColumns = `c.state, c.archived_at,
    (c.state->>'phase'='dispatch_unknown' OR EXISTS(SELECT 1 FROM inspection_tasks t WHERE t.chat_id=c.id AND t.status='dispatch_unknown')) AS uncertain,
    EXISTS(SELECT 1 FROM inspection_tasks t WHERE t.chat_id=c.id) AS has_tasks,
    EXISTS(SELECT 1 FROM inspection_tasks t WHERE t.chat_id=c.id AND t.status NOT IN ${terminalSql}) AS unfinished`;

  function chatView(row) {
    if (!row) return;
    const { taskId, phase, ...state } = row.state;
    return { ...state, phase: row.uncertain ? 'dispatch_unknown' : 'draft',
      ...(row.archived_at && { archivedAt: row.archived_at }),
      canDelete: !row.uncertain && !row.unfinished && (row.has_tasks || (phase === 'draft' && taskId == null)),
      canArchive: !row.archived_at };
  }

  function persisted(session) {
    const { tasks, taskVersion, canDelete, canArchive, taskId, request, draftBase, ...state } = session;
    // A dispatch checkpoint is persisted in the task table, not in the chat JSON.
    return { ...state, phase: 'draft' };
  }
  async function transaction(operation) {
    const connection = await pool.connect();
    let broken = false;
    try {
      await connection.query('BEGIN');
      const result = await operation(connection);
      await connection.query('COMMIT');
      return result;
    } catch (error) {
      try { await connection.query('ROLLBACK'); } catch { broken = true; }
      throw error;
    } finally {
      connection.release(broken);
    }
  }

  async function writeOperation(connection, session) {
    const operation = session.operation;
    if (!operation) return;
    await connection.query(
      `INSERT INTO inspection_task_operations (confirmation_id, chat_id, device_id, record)
       VALUES ($1,$2,$3,$4) ON CONFLICT (confirmation_id)
       DO UPDATE SET record=EXCLUDED.record, updated_at=now()
       WHERE inspection_task_operations.record IS DISTINCT FROM EXCLUDED.record`,
      [operation.confirmationId, session.id, operation.deviceId ?? session.deviceId, operation]);
  }

  return {
    ...tasks,
    pool,
    memory,
    pointCatalog: () => readPointCatalog(pool, baseCatalog),
    subscribeTasks: listener.subscribe,
    ping: () => pool.query('SELECT 1'),
    async close() { await listener.close(); await pool.end(); },
    async create(session) {
      await pool.query('INSERT INTO inspection_chats (id, device_id, state) VALUES ($1,$2,$3)', [session.id, session.deviceId, session]);
    },
    async save(session) {
      await pool.query('UPDATE inspection_chats SET state=$2 WHERE id=$1', [session.id, session]);
    },
    async claimConfirmation(session, proposalId, apply, turn) {
      return transaction(async connection => {
        await connection.query('SELECT id FROM inspection_chats WHERE id=$1 FOR UPDATE', [session.id]);
        const { rowCount } = await connection.query(
          `UPDATE inspection_chats SET state=$2
           WHERE id=$1 AND deleted_at IS NULL AND archived_at IS NULL AND state->'pending'->>'id'=$3
             AND state->'pending'->>'state'='proposed'
             AND state->'pending'->>'deviceId'=$5
             AND (state->'pending'->>'expiresAt')::bigint > extract(epoch FROM clock_timestamp()) * 1000
             AND NOT EXISTS(SELECT 1 FROM inspection_task_operations o WHERE o.confirmation_id=$3)
             AND ($4::text IS NULL OR EXISTS(SELECT 1 FROM inspection_tasks t WHERE t.chat_id=$1 AND t.id=$4
               AND t.device_id=$5 AND t.device_task_id=$6 AND t.status NOT IN ${terminalSql}))`,
          [session.id, persisted(session), proposalId, session.pending?.state === 'confirmed' ? session.pending.localTaskId ?? null : null,
            session.pending?.deviceId ?? session.deviceId, session.pending?.taskId ?? null]);
        if (rowCount !== 1) return false;
        if (apply) await apply(connection);
        await writeOperation(connection, session);
        if (turn) {
          const { rows } = await connection.query(
            `INSERT INTO inspection_chat_messages(chat_id,role,body,turn_id) VALUES ($1,'user',$2,$3)
             ON CONFLICT (chat_id, turn_id, role) WHERE turn_id IS NOT NULL DO NOTHING RETURNING id`,
            [session.id, { text: turn.text, ...(turn.action && { action: turn.action }),
              ...(turn.uiScopeArea && { ui_scope_area: turn.uiScopeArea }) }, turn.turnId]);
          if (!rows.length) return false;
          turn.userMessageId = rows[0].id;
          await connection.query(`UPDATE inspection_chats SET state=jsonb_set(state,'{title}',to_jsonb($2::text))
            WHERE id=$1 AND state->>'title' IS NULL`, [session.id, turn.text.slice(0, 28)]);
        }
        return true;
      });
    },
    async saveOperation(session) {
      await transaction(async connection => {
        await connection.query(`UPDATE inspection_chats SET state=($2::jsonb - 'pending')
          || jsonb_build_object('pending', state->'pending') WHERE id=$1`, [session.id, persisted(session)]);
        await writeOperation(connection, session);
      });
    },
    async get(id) {
      const { rows } = await pool.query(
        `SELECT ${chatColumns} FROM inspection_chats c WHERE id=$1 AND deleted_at IS NULL`, [id]);
      const view = chatView(rows[0]);
      if (!view) return;
      const snapshot = await tasks.taskSnapshot(id);
      if (!snapshot) return;
      const uncertain = snapshot.tasks.some(task => task.status === 'dispatch_unknown')
        || (!snapshot.tasks.length && rows[0].state.phase === 'dispatch_unknown');
      return { ...view, phase: uncertain ? 'dispatch_unknown' : 'draft',
        tasks: snapshot.tasks, taskVersion: snapshot.version,
        draftBase: { id: rows[0].state.taskDraft?.draft_id ?? null,
          version: rows[0].state.draftVersion ?? rows[0].state.taskDraft?.version ?? 0,
          pendingId: rows[0].state.pending?.id ?? null, pendingState: rows[0].state.pending?.state ?? null,
          operation: rows[0].state.operation ?? null } };
    },
    async list(archived = false) {
      const { rows } = await pool.query(
        `SELECT ${chatColumns}, req.record AS latest_request
         FROM inspection_chats c
         LEFT JOIN LATERAL (
           SELECT r.record FROM inspection_requests r WHERE r.chat_id=c.id ORDER BY r.updated_at DESC LIMIT 1
         ) req ON true
         WHERE c.deleted_at IS NULL AND (c.archived_at IS NOT NULL)=$1
         ORDER BY c.archived_at DESC NULLS LAST, c.created_at DESC`, [archived]);
      const now = Date.now();
      return rows.map(row => {
        const view = chatView(row);
        let request = row.latest_request ?? null;
        if (request && ['pending', 'queued'].includes(request.state) && Date.parse(request.deadline_at) <= now) {
          request = { ...request, state: 'failed', error: '上次请求未完成，请重试。', finished_at: new Date(now).toISOString() };
        }
        return { ...view, request };
      });
    },
    async remove(id) {
      return transaction(async db => {
        await db.query('SELECT id FROM inspection_chats WHERE id=$1 FOR UPDATE', [id]);
        const { rowCount } = await db.query(`UPDATE inspection_chats c SET deleted_at=now()
         WHERE id=$1 AND deleted_at IS NULL AND state->>'phase' IS DISTINCT FROM 'dispatch_unknown'
           AND (EXISTS(SELECT 1 FROM inspection_tasks t WHERE t.chat_id=c.id)
             OR (state->>'phase'='draft' AND state->>'taskId' IS NULL))
           AND NOT EXISTS(SELECT 1 FROM inspection_tasks t WHERE t.chat_id=c.id AND t.status NOT IN ${terminalSql})`, [id]);
        return rowCount === 1;
      });
    },
    async archive(id) {
      return transaction(async db => {
        await db.query('SELECT id FROM inspection_chats WHERE id=$1 FOR UPDATE', [id]);
        const { rowCount } = await db.query(`UPDATE inspection_chats c SET archived_at=COALESCE(archived_at, now())
         WHERE id=$1 AND deleted_at IS NULL`, [id]);
        return rowCount === 1;
      });
    },
    async findTurn(id, turnId) {
      const { rows } = await pool.query(
        'SELECT id, role, body FROM inspection_chat_messages WHERE chat_id=$1 AND turn_id=$2', [id, turnId]);
      return rows;
    },
    async saveRequest(id, requestId, record) {
      await pool.query(`INSERT INTO inspection_requests(chat_id,client_request_id,record) VALUES($1,$2,$3)
        ON CONFLICT(chat_id,client_request_id) DO UPDATE SET record=EXCLUDED.record,updated_at=now()`,
        [id, requestId, record]);
    },
    async requestState(id) {
      const { rows: [row] } = await pool.query(`SELECT record FROM inspection_requests WHERE chat_id=$1
        ORDER BY updated_at DESC LIMIT 1`, [id]);
      if (!row) return null;
      const record = row.record;
      if (['pending', 'queued'].includes(record.state) && Date.parse(record.deadline_at) <= Date.now()) {
        const failed = { ...record, state: 'failed', error: '上次请求未完成，请重试。', finished_at: new Date().toISOString() };
        await pool.query(`UPDATE inspection_requests SET record=$3,updated_at=now()
          WHERE chat_id=$1 AND client_request_id=$2 AND record->>'state' IN ('pending','queued')`,
          [id, record.client_request_id, failed]);
        return failed;
      }
      return record;
    },
    async beginTurn(id, text, turnId, action, uiScopeArea) {
      const { rows } = await pool.query(
        `INSERT INTO inspection_chat_messages(chat_id,role,body,turn_id) VALUES ($1,'user',$2,$3)
         ON CONFLICT (chat_id, turn_id, role) WHERE turn_id IS NOT NULL DO NOTHING RETURNING id`,
        [id, { text, ...(action && { action }), ...(uiScopeArea && { ui_scope_area: uiScopeArea }) }, turnId]);
      if (rows.length) {
        await pool.query(`UPDATE inspection_chats SET state=jsonb_set(state,'{title}',to_jsonb($2::text))
          WHERE id=$1 AND state->>'title' IS NULL`, [id, text.slice(0, 28)]);
        return { userMessageId: rows[0].id };
      }
      const existing = await pool.query(
        'SELECT id, role, body FROM inspection_chat_messages WHERE chat_id=$1 AND turn_id=$2', [id, turnId]);
      return { existing: existing.rows };
    },
    async readQueryDrafts(id) {
      const { rows } = await pool.query(`SELECT body->'card' AS card, created_at AS "createdAt"
        FROM inspection_chat_messages WHERE chat_id=$1 AND role='assistant' AND body->'card'->>'kind'='submit'
        ORDER BY id DESC`, [id]);
      return rows.map(({ card, createdAt }) => ({ ...card, createdAt: card.createdAt ?? createdAt ?? (card.expiresAt - 60_000), state: 'closed' }));
    },
    async commitReply(session, reply, turnId, confirmationId = null, replaceId = null, { readonly, supersededId = null, baseDraft } = {}) {
      return transaction(async connection => {
        if (!readonly) {
          if (baseDraft) {
            const { rows: [current] } = await connection.query('SELECT state FROM inspection_chats WHERE id=$1 FOR UPDATE', [session.id]);
            const state = current?.state;
            const version = state?.draftVersion ?? state?.taskDraft?.version ?? 0;
            const draftId = state?.taskDraft?.draft_id ?? null;
            if (version !== baseDraft.version || draftId !== baseDraft.id
              || (state?.pending?.id ?? null) !== baseDraft.pendingId || (state?.pending?.state ?? null) !== baseDraft.pendingState
              || JSON.stringify(state?.operation ?? null) !== JSON.stringify(baseDraft.operation)) {
              throw Object.assign(new Error('任务内容在你发出消息后发生了变化，请重新说明修改内容。'),
                { status: 409, code: 'DRAFT_VERSION_CONFLICT', currentState: state });
            }
          }
          const { rowCount } = await connection.query(`UPDATE inspection_chats SET state=CASE WHEN $3::boolean THEN $2::jsonb
          ELSE ($2::jsonb - 'pending') || jsonb_build_object('pending', CASE
            WHEN state->'pending'->>'id'=$6 THEN $2::jsonb->'pending'
            WHEN state->'pending'->>'id'=$4 THEN NULL ELSE state->'pending' END) END WHERE id=$1
            AND (NOT $3::boolean OR $4::text IS NULL OR state->'pending'->>'id'=$4)
            AND ($5::text IS NULL OR (deleted_at IS NULL AND archived_at IS NULL AND state->'pending'->>'id'=$5
              AND state->'pending'->>'state'='proposed'
              AND (state->'pending'->>'expiresAt')::bigint > extract(epoch FROM clock_timestamp()) * 1000))`,
            [session.id, persisted(session), Boolean(reply.card), confirmationId, replaceId, supersededId]);
          if (!rowCount) throw Object.assign(new Error('这张卡片已失效，请重新核对任务。'), { status: 409 });
          await writeOperation(connection, session);
        }
        const { rows } = await connection.query(
          "INSERT INTO inspection_chat_messages(chat_id,role,body,turn_id) VALUES ($1,'assistant',$2,$3) RETURNING id",
          [session.id, reply, turnId]);
        return rows[0].id;
      });
    },
    async history(id, limit, before = null) {
      const { rows } = await pool.query(
        'SELECT id, role, body FROM inspection_chat_messages WHERE chat_id=$1 AND ($3::bigint IS NULL OR id < $3) ORDER BY id DESC LIMIT $2',
        [id, limit, before]);
      return rows.reverse().map(({ id, role, body }) => ({ ...body, id, role }));
    },
    async recall(id, query, before, sourceId) {
      const { rows } = await pool.query(
        `SELECT id, body->>'text' AS text FROM inspection_chat_messages
         WHERE chat_id=$1 AND id<$3 AND role='user'
           AND (id=$4 OR (body->'action' IS NULL AND strpos(lower(body->>'text'), lower($2))>0))
         ORDER BY id DESC LIMIT 4`,
        [id, query?.trim() || null, before, sourceId ?? null]);
      return rows.reverse();
    }
  };
}

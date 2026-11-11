import pg from 'pg';

export async function openStore(connectionString) {
  const pool = new pg.Pool({
    connectionString, connectionTimeoutMillis: 5000, statement_timeout: 10000,
    lock_timeout: 3000, query_timeout: 15000
  });
  pool.on('error', error => console.error('PostgreSQL idle connection:', error.code ?? error.name));
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS inspection_chats (
        id text PRIMARY KEY, device_id text NOT NULL, state jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS inspection_chat_messages (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        chat_id text NOT NULL REFERENCES inspection_chats(id),
        role text NOT NULL, body jsonb NOT NULL
      );
      ALTER TABLE inspection_chats ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
      ALTER TABLE inspection_chats ADD COLUMN IF NOT EXISTS archived_at timestamptz;
      CREATE INDEX IF NOT EXISTS inspection_chat_messages_chat_id ON inspection_chat_messages(chat_id, id);
      ALTER TABLE inspection_chat_messages ADD COLUMN IF NOT EXISTS turn_id text;
      CREATE UNIQUE INDEX IF NOT EXISTS inspection_chat_messages_turn_role
        ON inspection_chat_messages(chat_id, turn_id, role) WHERE turn_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS inspection_tasks (
        chat_id text PRIMARY KEY REFERENCES inspection_chats(id),
        device_id text NOT NULL,
        device_task_id text,
        status text NOT NULL,
        command jsonb,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS inspection_tasks_device_updated ON inspection_tasks(device_id, updated_at DESC);
      INSERT INTO inspection_tasks (chat_id, device_id, device_task_id, status, updated_at)
        SELECT id, device_id, state->>'taskId', COALESCE(state->>'phase', 'active'), created_at
        FROM inspection_chats
        WHERE state->>'taskId' IS NOT NULL OR state->>'phase' = 'dispatch_unknown'
        ON CONFLICT (chat_id) DO NOTHING;
    `);
  } catch (error) {
    await pool.end();
    throw error;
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

  return {
    ping: () => pool.query('SELECT 1'),
    close: () => pool.end(),
    async create(session) {
      await pool.query('INSERT INTO inspection_chats (id, device_id, state) VALUES ($1,$2,$3)', [session.id, session.deviceId, session]);
    },
    async save(session) {
      await pool.query('UPDATE inspection_chats SET state=$2 WHERE id=$1', [session.id, session]);
    },
    async claimConfirmation(session, proposalId) {
      const { rowCount } = await pool.query(
        `UPDATE inspection_chats SET state=$2
         WHERE id=$1 AND deleted_at IS NULL AND archived_at IS NULL AND state->'pending'->>'id'=$3
           AND state->'pending'->>'state'='proposed'
           AND (state->'pending'->>'expiresAt')::bigint > extract(epoch FROM clock_timestamp()) * 1000`,
        [session.id, session, proposalId]);
      return rowCount === 1;
    },
    async get(id) {
      const { rows } = await pool.query(
        'SELECT state, archived_at FROM inspection_chats WHERE id=$1 AND deleted_at IS NULL', [id]);
      const row = rows[0];
      return row?.archived_at ? { ...row.state, archivedAt: row.archived_at } : row?.state;
    },
    async list() {
      const { rows } = await pool.query(
        'SELECT state FROM inspection_chats WHERE deleted_at IS NULL AND archived_at IS NULL ORDER BY created_at DESC');
      return rows.map(({ state }) => state);
    },
    async remove(id) {
      const { rowCount } = await pool.query(
        `UPDATE inspection_chats SET deleted_at=now()
         WHERE id=$1 AND deleted_at IS NULL AND archived_at IS NULL
           AND state->>'phase'='draft' AND state->>'taskId' IS NULL`, [id]);
      return rowCount === 1;
    },
    async archive(id) {
      const { rowCount } = await pool.query(
        `UPDATE inspection_chats SET archived_at=COALESCE(archived_at, now())
         WHERE id=$1 AND deleted_at IS NULL AND state->>'phase' IN ('completed', 'canceled', 'failed')`, [id]);
      return rowCount === 1;
    },
    async findTurn(id, turnId) {
      const { rows } = await pool.query(
        'SELECT id, role, body FROM inspection_chat_messages WHERE chat_id=$1 AND turn_id=$2', [id, turnId]);
      return rows;
    },
    async beginTurn(id, text, turnId, action) {
      const { rows } = await pool.query(
        `INSERT INTO inspection_chat_messages(chat_id,role,body,turn_id) VALUES ($1,'user',$2,$3)
         ON CONFLICT (chat_id, turn_id, role) WHERE turn_id IS NOT NULL DO NOTHING RETURNING id`,
        [id, { text, ...(action && { action }) }, turnId]);
      if (rows.length) return { userMessageId: rows[0].id };
      const existing = await pool.query(
        'SELECT id, role, body FROM inspection_chat_messages WHERE chat_id=$1 AND turn_id=$2', [id, turnId]);
      return { existing: existing.rows };
    },
    async checkpointDispatch(session, command) {
      await transaction(async connection => {
        await connection.query('UPDATE inspection_chats SET state=$2 WHERE id=$1', [session.id, session]);
        await connection.query(`
          INSERT INTO inspection_tasks (chat_id, device_id, status, command)
          VALUES ($1,$2,'dispatch_unknown',$3)
          ON CONFLICT (chat_id) DO UPDATE SET status=EXCLUDED.status, command=EXCLUDED.command,
            device_task_id=NULL, updated_at=now()
        `, [session.id, session.deviceId, command]);
      });
    },
    async commitReply(session, reply, observation, turnId) {
      return transaction(async connection => {
        await connection.query('UPDATE inspection_chats SET state=$2 WHERE id=$1', [session.id, session]);
        if (observation) {
          await connection.query(`
            UPDATE inspection_tasks SET device_task_id=$2, status=$3, updated_at=now()
            WHERE chat_id=$1 AND (status NOT IN ('completed','canceled','failed') OR status=$3)
          `, [session.id, observation.taskId, observation.status]);
        }
        const { rows } = await connection.query(
          "INSERT INTO inspection_chat_messages(chat_id,role,body,turn_id) VALUES ($1,'assistant',$2,$3) RETURNING id",
          [session.id, reply, turnId]);
        return rows[0].id;
      });
    },
    async listTasks(deviceId, limit, offset) {
      const { rows } = await pool.query(`
        SELECT tasks.chat_id AS "chatId", tasks.device_id AS "deviceId", tasks.device_task_id AS "taskId",
          tasks.status, tasks.command, tasks.updated_at AS "updatedAt", chats.state->>'title' AS title,
          chats.deleted_at IS NOT NULL AS "chatDeleted", chats.archived_at IS NOT NULL AS "chatArchived"
        FROM inspection_tasks tasks JOIN inspection_chats chats ON chats.id=tasks.chat_id
        WHERE tasks.device_id=$1 ORDER BY tasks.updated_at DESC, tasks.chat_id LIMIT $2 OFFSET $3
      `, [deviceId, limit, offset]);
      return rows;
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

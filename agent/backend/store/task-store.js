import { randomUUID } from 'node:crypto';
import { normalizeTaskStatus, terminalTask } from '../../agent/task-state.js';
import { createTaskMemoryRecord, mergeTaskObservation, mergeTaskReport } from '../../agent/memory/task-memory.js';
import { formatTaskEventChunk } from '../../agent/memory/recall.js';
import { problem } from '../../harness/confirmation-guard.js';

export const taskChannel = 'inspection_task_changed';
export const terminalSql = "('completed','canceled','failed','rejected','not_sent')";
const columns = `t.id, t.chat_id AS "chatId", t.device_id AS "deviceId", t.device_task_id AS "taskId",
  t.status, t.summary, t.cancel_state AS "cancelState", t.reason, t.updated_at AS "updatedAt", t.created_at AS "createdAt"`;
const reasonText = value => typeof value === 'string' ? value.trim().slice(0, 1000) || null : null;

export async function migrateTasks(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS inspection_tasks (
      id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
      chat_id text NOT NULL REFERENCES inspection_chats(id), device_id text NOT NULL, device_task_id text,
      status text NOT NULL, command jsonb, updated_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE inspection_tasks ADD COLUMN IF NOT EXISTS id text NOT NULL DEFAULT gen_random_uuid()::text;
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='inspection_tasks'::regclass
        AND contype='p' AND pg_get_constraintdef(oid)='PRIMARY KEY (chat_id)') THEN
        ALTER TABLE inspection_tasks DROP CONSTRAINT inspection_tasks_pkey, ADD PRIMARY KEY (id);
      END IF;
    END $$;
    ALTER TABLE inspection_tasks ADD COLUMN IF NOT EXISTS summary jsonb;
    ALTER TABLE inspection_tasks ADD COLUMN IF NOT EXISTS cancel_state text;
    ALTER TABLE inspection_tasks ADD COLUMN IF NOT EXISTS reason text;
    ALTER TABLE inspection_tasks ADD COLUMN IF NOT EXISTS created_at timestamptz;
    ALTER TABLE inspection_tasks ADD COLUMN IF NOT EXISTS result jsonb;
    ALTER TABLE inspection_tasks ADD COLUMN IF NOT EXISTS platform_run_id text;
    ALTER TABLE inspection_chats ADD COLUMN IF NOT EXISTS task_event_version bigint NOT NULL DEFAULT 0;
    CREATE INDEX IF NOT EXISTS inspection_tasks_chat ON inspection_tasks(chat_id);
    CREATE INDEX IF NOT EXISTS inspection_tasks_device_updated ON inspection_tasks(device_id, updated_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS inspection_tasks_platform_run ON inspection_tasks(platform_run_id) WHERE platform_run_id IS NOT NULL;
    INSERT INTO inspection_tasks(chat_id,device_id,device_task_id,status,updated_at,created_at)
      SELECT c.id,c.device_id,c.state->>'taskId',COALESCE(c.state->>'phase','active'),c.created_at,c.created_at
      FROM inspection_chats c
      WHERE (c.state->>'taskId' IS NOT NULL OR c.state->>'phase'='dispatch_unknown')
        AND NOT EXISTS (SELECT 1 FROM inspection_tasks t WHERE t.chat_id=c.id);
    CREATE UNIQUE INDEX IF NOT EXISTS inspection_tasks_device_task ON inspection_tasks(device_id,device_task_id)
      WHERE device_task_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS inspection_tasks_uncertain_dispatch ON inspection_tasks(chat_id)
      WHERE status='dispatch_unknown';
    CREATE TABLE IF NOT EXISTS inspection_task_events (
      chat_id text NOT NULL REFERENCES inspection_chats(id), version bigint NOT NULL,
      task_id text NOT NULL REFERENCES inspection_tasks(id), body jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(chat_id,version)
    );
    UPDATE inspection_tasks t SET created_at=COALESCE((SELECT min(created_at) FROM inspection_task_events e WHERE e.task_id=t.id),t.updated_at)
      WHERE t.created_at IS NULL;
    ALTER TABLE inspection_tasks ALTER COLUMN created_at SET DEFAULT now();
  `);
}

export function taskStore(pool, transaction) {
  // A chat row lock orders state changes and cursors by commit, even across app instances.
  async function lockChat(db, chatId) {
    const { rows: [row] } = await db.query(
      'SELECT archived_at FROM inspection_chats WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [chatId]);
    return row;
  }

  async function append(db, task) {
    const { rows: [{ version }] } = await db.query(`UPDATE inspection_chats SET task_event_version=task_event_version+1
      WHERE id=$1 RETURNING task_event_version AS version`, [task.chatId]);
    const data = { version, task };
    await db.query('INSERT INTO inspection_task_events(chat_id,version,task_id,body) VALUES($1,$2,$3,$4)',
      [task.chatId, version, task.id, data]);
    await db.query('SELECT pg_notify($1,$2)', [taskChannel, task.chatId]);
    return task;
  }

  async function writeTaskMemory(db, task, { command, summary, evidence, appendChunk = false } = {}) {
    if (!task?.id || !task?.chatId) return;
    const { rows: [existingRow] } = await db.query(
      'SELECT memory FROM inspection_task_memories WHERE task_id=$1',
      [task.id]
    );
    const base = existingRow?.memory
      ?? createTaskMemoryRecord({
        id: task.id,
        chatId: task.chatId,
        deviceId: task.deviceId,
        taskId: task.taskId ?? null,
        status: task.status,
        command: command ?? task.command ?? null,
        summary: summary ?? task.summary ?? null,
        createdAt: task.createdAt
      });
    const nextMemory = evidence ? mergeTaskObservation(base, evidence) : base;
    await db.query(
      `INSERT INTO inspection_task_memories (task_id, chat_id, memory, updated_at)
       VALUES ($1, $2, $3::jsonb, now())
       ON CONFLICT (task_id) DO UPDATE SET
         memory = EXCLUDED.memory,
         updated_at = now()`,
      [task.id, task.chatId, JSON.stringify(nextMemory)]
    );
    if (appendChunk) {
      const pointNames = (nextMemory.params?.points ?? []).map(p => (typeof p === 'string' ? p : p?.name)).filter(Boolean);
      const summaryText = pointNames.length ? `点位：${pointNames.join(' → ')}` : '';
      const chunkText = formatTaskEventChunk({
        taskId: nextMemory.deviceTaskId ?? task.taskId ?? task.id,
        deviceId: task.deviceId,
        status: nextMemory.status ?? task.status,
        summary: summaryText,
        results: evidence?.results ?? nextMemory.results,
        alarms: nextMemory.alarms,
        reason: evidence?.reason ?? task.reason
      });
      if (chunkText) {
        await db.query(
          `INSERT INTO inspection_memory_chunks (chat_id, source, source_msg_id, text)
           VALUES ($1, 'task_event', NULL, $2)`,
          [task.chatId, chunkText]
        );
      }
    }
  }

  return {
    async recordTaskReport(task, action, report, { skipStatusChunk = false } = {}) {
      if (!task?.id || !task?.chatId || !report) return;
      return transaction(async db => {
        const { rows: [existingRow] } = await db.query(
          'SELECT memory FROM inspection_task_memories WHERE task_id=$1',
          [task.id]
        );
        const base = existingRow?.memory ?? createTaskMemoryRecord(task);
        const nextMemory = mergeTaskReport(base, action, report);
        await db.query(
          `INSERT INTO inspection_task_memories (task_id, chat_id, memory, updated_at)
           VALUES ($1, $2, $3::jsonb, now())
           ON CONFLICT (task_id) DO UPDATE SET
             memory = EXCLUDED.memory,
             updated_at = now()`,
          [task.id, task.chatId, JSON.stringify(nextMemory)]
        );
        const alarms = action === 'alarms' && Array.isArray(report.alarms) ? report.alarms : undefined;
        const results = !skipStatusChunk && action === 'status' && Array.isArray(report.results) && report.results.length ? report.results : undefined;
        if (alarms?.length || results?.length) {
          const chunkText = formatTaskEventChunk({
            taskId: task.taskId ?? task.id,
            deviceId: task.deviceId,
            status: report.status ?? nextMemory.status,
            results,
            alarms
          });
          if (chunkText) {
            await db.query(
              `INSERT INTO inspection_memory_chunks (chat_id, source, source_msg_id, text)
               VALUES ($1, 'task_event', NULL, $2)`,
              [task.chatId, chunkText]
            );
          }
        }
        return nextMemory;
      });
    },
    async readQueryTasks(chatId, currentDeviceIds = []) {
      const { rows } = await pool.query(`SELECT ${columns}, t.command, t.result FROM inspection_tasks t
        JOIN inspection_chats c ON c.id=t.chat_id WHERE t.chat_id=$1 OR (c.deleted_at IS NULL
          AND t.device_id=ANY($2::text[]) AND t.device_task_id IS NOT NULL AND t.status NOT IN ${terminalSql})
        ORDER BY t.created_at DESC,t.id`, [chatId, currentDeviceIds]);
      return rows;
    },
    async readDeviceTaskMatches(deviceId, runIds) {
      const { rows } = await pool.query(`SELECT ${columns}, t.command, t.platform_run_id AS "platformRunId" FROM inspection_tasks t
        WHERE t.device_id=$1 AND (t.device_task_id=ANY($2::text[]) OR t.platform_run_id=ANY($2::text[]) OR t.status IN ('queued','accepted','active','dispatch_unknown'))`, [deviceId, runIds]);
      return rows;
    },
    async checkpointDispatch(session, command, summary, id = randomUUID(), deviceId = session.deviceId) {
      return transaction(async db => {
        const chat = await lockChat(db, session.id);
        if (!chat || chat.archived_at) throw problem(409, '会话已关闭。');
        const { rows } = await db.query(`INSERT INTO inspection_tasks AS t (id,chat_id,device_id,status,command,summary,platform_run_id)
          VALUES($1,$2,$3,'dispatch_unknown',$4,$5,$1) ON CONFLICT DO NOTHING RETURNING ${columns}`,
          [id, session.id, deviceId, command, summary]);
        if (!rows.length) throw problem(409, '该下发已记录，或上一条下发仍待核实。');
        await append(db, rows[0]);
        await writeTaskMemory(db, rows[0], { command, summary });
        return id;
      });
    },
    async finishDispatch(chatId, id, { status, taskId, reason, results }) {
      return transaction(async db => {
        await lockChat(db, chatId);
        const { rows: [row] } = await db.query(`UPDATE inspection_tasks AS t SET status=$3,device_task_id=$4,
          reason=$5,result=$6,updated_at=now() WHERE chat_id=$1 AND id=$2 AND status='dispatch_unknown' RETURNING ${columns}`,
          [chatId, id, status, taskId ?? null, reasonText(reason), status === 'completed' && Array.isArray(results) ? JSON.stringify(results) : null]);
        if (!row) return row;
        await writeTaskMemory(db, row, {
          evidence: { status, taskId: taskId ?? null, reason: reasonText(reason), results },
          appendChunk: Boolean(taskId) || terminalTask(status)
        });
        return append(db, row);
      });
    },
    async observeTask(deviceId, taskId, evidence) {
      return transaction(async db => {
        const { rows: [owner] } = await db.query('SELECT chat_id FROM inspection_tasks WHERE device_id=$1 AND device_task_id=$2', [deviceId, taskId]);
        if (!owner || !await lockChat(db, owner.chat_id)) return;
      const { rows: [task] } = await db.query(`SELECT ${columns}, t.result FROM inspection_tasks t WHERE device_id=$1 AND device_task_id=$2`, [deviceId, taskId]);
        if (!task) return;
        const status = terminalTask(task.status) ? task.status : nextStatus(task.status, evidence.status);
        const cancelState = terminalTask(status) ? null : evidence.cancelState ?? task.cancelState;
        const incomingReason = reasonText(evidence.reason);
        const reason = status !== task.status || cancelState !== task.cancelState ? incomingReason :
          task.reason ?? (status === evidence.status ? incomingReason : null);
        const result = status === 'completed' && evidence.status === 'completed' && Array.isArray(evidence.results)
          ? evidence.results : task.result;
        if (status === task.status && cancelState === task.cancelState && reason === task.reason
          && JSON.stringify(result) === JSON.stringify(task.result)) return task;
        const { rows: [updated] } = await db.query(`UPDATE inspection_tasks AS t SET status=$2,cancel_state=$3,reason=$4,
          result=$5,updated_at=now() WHERE id=$1 RETURNING ${columns}`, [task.id, status, cancelState, reason, JSON.stringify(result ?? null)]);
        await writeTaskMemory(db, updated, {
          evidence: { status, cancelState, reason, results: Array.isArray(result) ? result : undefined, taskId },
          appendChunk: status !== task.status || (Array.isArray(evidence.results) && evidence.results.length > 0)
        });
        return append(db, updated);
      });
    },
    async taskSnapshot(chatId) {
      const { rows: [row] } = await pool.query(`SELECT c.task_event_version::text AS version,
        COALESCE((SELECT jsonb_agg(row_to_json(task) ORDER BY task."updatedAt" DESC,task.id)
          FROM (SELECT ${columns} FROM inspection_tasks t WHERE t.chat_id=c.id) task),'[]'::jsonb) AS tasks
        FROM inspection_chats c WHERE c.id=$1 AND c.deleted_at IS NULL`, [chatId]);
      return row;
    },
    async taskEvents(chatId, after) {
      const { rows: [row] } = await pool.query(`SELECT c.task_event_version::text AS version,
        COALESCE((SELECT jsonb_agg(e.body ORDER BY e.version) FROM
          (SELECT version,body FROM inspection_task_events WHERE chat_id=c.id AND version>$2 ORDER BY version LIMIT 100) e),
          '[]'::jsonb) AS events FROM inspection_chats c WHERE c.id=$1 AND c.deleted_at IS NULL`, [chatId, after]);
      return row;
    },
    async listTasks(deviceId, limit, offset) {
      const { rows } = await pool.query(`SELECT ${columns}, c.device_id AS "chatDeviceId", t.command, c.state->>'title' AS title,
        c.deleted_at IS NOT NULL AS "chatDeleted", c.archived_at IS NOT NULL AS "chatArchived"
        FROM inspection_tasks t JOIN inspection_chats c ON c.id=t.chat_id
        WHERE t.device_id=$1 ORDER BY t.updated_at DESC,t.id LIMIT $2 OFFSET $3`, [deviceId, limit, offset]);
      return rows;
    }
  };
}

const liveProgress = ['active', 'accepted', 'queued', 'running'];
function nextStatus(current, incoming) {
  incoming = normalizeTaskStatus(incoming);
  if (['completed', 'canceled', 'failed'].includes(incoming)) return incoming;
  return liveProgress.indexOf(incoming) > liveProgress.indexOf(current) ? incoming : current;
}

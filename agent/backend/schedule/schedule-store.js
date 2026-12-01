import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { localDay } from './schedule-time.js';

const schema = `
CREATE TABLE IF NOT EXISTS inspection_schedules (
  id uuid PRIMARY KEY, device_id text NOT NULL, version integer NOT NULL,
  state text NOT NULL, config jsonb NOT NULL, next_planned_at timestamptz,
  blocked_days text[] NOT NULL DEFAULT '{}', failures integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS inspection_schedule_versions (
  schedule_id uuid REFERENCES inspection_schedules(id), version integer,
  config jsonb NOT NULL, PRIMARY KEY (schedule_id, version)
);
CREATE TABLE IF NOT EXISTS inspection_schedule_runs (
  id uuid PRIMARY KEY, schedule_id uuid NOT NULL REFERENCES inspection_schedules(id),
  schedule_version integer NOT NULL, planned_at timestamptz NOT NULL, slot_key text NOT NULL,
  state text NOT NULL, command jsonb NOT NULL, next_action_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0, cancel_attempts integer NOT NULL DEFAULT 0,
  uncertain boolean NOT NULL DEFAULT false, reason text, cancel_reason text,
  superseded_by uuid REFERENCES inspection_schedule_runs(id), dispatched_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS inspection_schedule_live_slot ON inspection_schedule_runs(slot_key)
  WHERE state IN ('pending_dispatch','dispatching','dispatched','running','cancel_pending','unknown');
CREATE INDEX IF NOT EXISTS inspection_schedule_run_lookup ON inspection_schedule_runs(schedule_id, planned_at DESC);
ALTER TABLE inspection_schedule_runs ADD COLUMN IF NOT EXISTS late_result jsonb;
ALTER TABLE inspection_schedule_runs ADD COLUMN IF NOT EXISTS route_snapshot jsonb;
ALTER TABLE inspection_schedules ADD COLUMN IF NOT EXISTS is_daily boolean NOT NULL DEFAULT false;
ALTER TABLE inspection_schedules ADD COLUMN IF NOT EXISTS device_task_id text;
ALTER TABLE inspection_schedules ADD COLUMN IF NOT EXISTS device_sync_state text;
ALTER TABLE inspection_schedules ADD COLUMN IF NOT EXISTS pending_cancel_task_id text;
ALTER TABLE inspection_schedules ADD COLUMN IF NOT EXISTS pending_cancel_reason text;
ALTER TABLE inspection_schedules ADD COLUMN IF NOT EXISTS pending_skip_days text[] NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS inspection_schedules_device_task ON inspection_schedules(device_id, device_task_id) WHERE device_task_id IS NOT NULL;
ALTER TABLE inspection_schedule_runs ADD COLUMN IF NOT EXISTS device_task_id text;
ALTER TABLE inspection_schedule_runs ADD COLUMN IF NOT EXISTS execution_key text;
ALTER TABLE inspection_schedule_runs ADD COLUMN IF NOT EXISTS progress integer;
ALTER TABLE inspection_schedule_runs ADD COLUMN IF NOT EXISTS results jsonb;
ALTER TABLE inspection_schedule_runs ADD COLUMN IF NOT EXISTS alarms jsonb;
ALTER TABLE inspection_schedule_runs ADD COLUMN IF NOT EXISTS started_at timestamptz;
ALTER TABLE inspection_schedule_runs ADD COLUMN IF NOT EXISTS finished_at timestamptz;
CREATE INDEX IF NOT EXISTS inspection_schedule_runs_device_task ON inspection_schedule_runs(device_task_id) WHERE device_task_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS inspection_schedule_runs_exec_key ON inspection_schedule_runs(schedule_id, execution_key) WHERE execution_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS inspection_schedule_proposals (
  id uuid PRIMARY KEY, payload jsonb NOT NULL, expires_at timestamptz NOT NULL, confirmed_at timestamptz
);
CREATE TABLE IF NOT EXISTS inspection_schedule_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  schedule_id uuid NOT NULL REFERENCES inspection_schedules(id),
  run_id uuid, event text NOT NULL, detail jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
`;

export async function transaction(client, callback) {
  await client.query('BEGIN');
  try {
    const value = await callback();
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export async function scheduleAudit(client, id, event, detail = {}, runId = null) {
  await client.query(
    'INSERT INTO inspection_schedule_audit(schedule_id,run_id,event,detail) VALUES ($1,$2,$3,$4)',
    [id, runId, event, detail]);
}

const stateAlias = { canceled: 'cancelled', conflict_cancelled: 'cancelled', accepted: 'dispatched', queued: 'dispatched' };
const textList = value => Array.isArray(value) && value.every(item => typeof item === 'string') ? value : null;
const isoOrNull = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value) : null;

// Archive one execution of a device-native daily task into the schedule's task data area.
export async function recordDailyExecution(db, rule, entry, taskId = rule.device_task_id) {
  if (!entry || typeof entry.status !== 'string' || !taskId) return false;
  const state = stateAlias[entry.status] ?? entry.status;
  const startedAt = isoOrNull(entry.started_at), finishedAt = isoOrNull(entry.finished_at);
  const planned = isoOrNull(entry.executed_at) ?? startedAt ?? finishedAt ?? new Date();
  const day = localDay(rule.config.timing, planned);
  const key = `${taskId}:${typeof entry.execution_id === 'string' ? entry.execution_id : isoOrNull(entry.executed_at)?.toISOString() ?? day}`;
  const progress = Number.isInteger(entry.progress) && entry.progress >= 0 && entry.progress <= 100 ? entry.progress : null;
  const { rows } = await db.query(`INSERT INTO inspection_schedule_runs(id,schedule_id,schedule_version,planned_at,slot_key,state,
      command,next_action_at,reason,device_task_id,execution_key,progress,results,alarms,started_at,finished_at,dispatched_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,now(),$8,$9,$5,$10,$11,$12,$13,$14,$4)
    ON CONFLICT (schedule_id, execution_key) WHERE execution_key IS NOT NULL DO UPDATE SET state=EXCLUDED.state,
      reason=COALESCE(EXCLUDED.reason,inspection_schedule_runs.reason),
      progress=COALESCE(EXCLUDED.progress,inspection_schedule_runs.progress),
      results=COALESCE(EXCLUDED.results,inspection_schedule_runs.results),
      alarms=COALESCE(EXCLUDED.alarms,inspection_schedule_runs.alarms),
      started_at=COALESCE(EXCLUDED.started_at,inspection_schedule_runs.started_at),
      finished_at=COALESCE(EXCLUDED.finished_at,inspection_schedule_runs.finished_at),updated_at=now()
    WHERE inspection_schedule_runs.state NOT IN ('completed','failed','cancelled','skipped') OR EXCLUDED.state=inspection_schedule_runs.state
    RETURNING id`, [randomUUID(), rule.id, rule.version, planned, key, state, rule.config.command,
    typeof entry.reason === 'string' ? entry.reason : null, taskId, progress,
    textList(entry.results) && JSON.stringify(entry.results), textList(entry.alarms) && JSON.stringify(entry.alarms),
    startedAt, finishedAt]);
  return rows.length > 0;
}

export async function openScheduleStore(connectionOrPool) {
  const ownsPool = typeof connectionOrPool === 'string';
  const pool = ownsPool
    ? new pg.Pool({ connectionString: connectionOrPool, max: 5, connectionTimeoutMillis: 5000, statement_timeout: 10000 })
    : connectionOrPool;
  if (ownsPool) pool.on('error', error => console.error('Schedule database:', error.code ?? error.name));
  const migration = await pool.connect().catch(async error => { if (ownsPool) await pool.end(); throw error; });
  try {
    await transaction(migration, async () => {
      await migration.query('SELECT pg_advisory_xact_lock(4317001)');
      await migration.query(schema);
    });
  } catch (error) {
    migration.release(true);
    if (ownsPool) await pool.end();
    throw error;
  }
  migration.release();
  async function locked(id, callback, tryOnly = false) {
    const client = await pool.connect();
    let acquired = false;
    let broken = false;
    try {
      const fn = tryOnly ? 'pg_try_advisory_lock' : 'pg_advisory_lock';
      const { rows } = await client.query(`SELECT ${fn}(hashtextextended($1, 4317)) AS locked`, [id]);
      acquired = !tryOnly || rows[0].locked;
      if (acquired) return await callback(client);
    } finally {
      if (acquired) {
        try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 4317))', [id]); }
        catch { broken = true; }
      }
      client.release(broken);
    }
  }
  return { pool, locked, close: () => ownsPool ? pool.end() : Promise.resolve() };
}

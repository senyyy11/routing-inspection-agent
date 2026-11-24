import pg from 'pg';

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

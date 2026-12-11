import assert from 'node:assert/strict';
import test from 'node:test';
import { dailyActivationTime, isDailyRecurrence, nextOccurrence, sendTime, validateRecurrence } from '../backend/schedule/schedule-time.js';
import { openScheduleStore } from '../backend/schedule/schedule-store.js';
import { scheduledRoute, scheduleService } from '../backend/schedule/schedules.js';
import { prepareInspection } from '../agent/draft/workflow.js';
import { scheduleWorker } from '../backend/schedule/schedule-worker.js';
import { catalog } from '../backend/catalog.js';
import { AGENT_SOURCE_ID, generateAgentTaskId, isAgentTaskId } from '../agent/task-id.js';

test('dispatch is a calendar day earlier in the rule timezone across DST', () => {
  const rule = validateRecurrence({ cron: '0 8 * * *', timeZone: 'America/Los_Angeles', startsOn: '2027-03-14', endsOn: null });
  const planned = nextOccurrence(rule, new Date('2027-03-13T00:00:00Z'));
  assert.equal(planned.toISOString(), '2027-03-14T15:00:00.000Z');
  assert.equal(sendTime(rule, planned).toISOString(), '2027-03-13T16:00:00.000Z');
});

test('version replacement keeps the old slot reserved until device cancellation is confirmed',
  { skip: !process.env.TEST_DATABASE_URL }, async () => {
    const store = await openScheduleStore(process.env.TEST_DATABASE_URL);
    const service = scheduleService(store, catalog, true);
    const planned = new Date();
    planned.setUTCDate(planned.getUTCDate() + 3);
    planned.setUTCHours(8, 0, 0, 0);
    const startsOn = planned.toISOString().slice(0, 10);
    const endsOn = new Date(+planned + 30 * 86400_000).toISOString().slice(0, 10);
    const recurrence = { cron: '0 8 * * *', timeZone: 'Etc/UTC', startsOn, endsOn };
    let now = new Date(+planned - 86400_000);
    let offline = false;
    const calls = [];
    const device = {
      isReady: () => true,
      async call(_deviceId, action, data) {
        calls.push({ action, data });
        if (action === 'cancel' && offline) throw new Error('offline');
        if (action === 'cancel') return { status: 'cancelled', taskId: data.taskId };
        return { status: action === 'create' ? 'queued' : 'unknown', taskId: data.taskId };
      }
    };
    const worker = scheduleWorker(store, device, () => now);
    const create = point => ({ deviceId: 'dog-001', recurrence, params: { points: [{ point }], detections: ['leaves'] } });
    try {
      const proposal = await service.makeProposal(create('pt-leaves-001'));
      assert.equal((await service.list()).length, 0);
      const { scheduleId } = await service.confirm(proposal.id);
      await assert.rejects(service.confirm(proposal.id), { status: 409 });
      await Promise.all([worker.tick(), worker.tick()]);
      const [old] = await service.runs(scheduleId);
      assert.equal(old.state, 'dispatched');
      assert.equal(calls.filter(call => call.action === 'create').length, 1);
      const change = await service.makeProposal({ ...create('pt-leaves-002'), scheduleId, baseVersion: 1 });
      await service.confirm(change.id);
      offline = true;
      await worker.tick();
      assert.equal((await service.get(scheduleId)).state, 'updating');
      assert.deepEqual((await service.runs(scheduleId)).map(run => run.state), ['cancel_pending']);
      assert.equal(calls.filter(call => call.action === 'create').length, 1);
      now = new Date(+now + 5 * 60_000);
      offline = false;
      await worker.tick();
      const [replacement, previous] = await service.runs(scheduleId);
      assert.equal(previous.state, 'superseded');
      assert.equal(previous.superseded_by, replacement.id);
      assert.equal(replacement.slot_key, old.slot_key);
      assert.notEqual(replacement.id, old.id);
      assert.equal(replacement.schedule_version, 2);
      assert.equal(replacement.command.points[0].pointId, 'pt-leaves-002');
      assert.deepEqual(calls.slice(-2).map(call => [call.action, call.data.taskId]),
        [['cancel', old.device_task_id], ['create', replacement.device_task_id]]);
      await worker.onResult('dog-001', { taskId: old.device_task_id, status: 'completed' });
      const [currentRun, historical] = await service.runs(scheduleId);
      assert.equal(currentRun.state, 'dispatched');
      assert.equal(historical.late_result.state, 'completed');
      await worker.onResult('dog-001', { taskId: replacement.device_task_id, status: 'skipped', reason: '围栏检查失败' });
      assert.equal((await service.runs(scheduleId))[0].state, 'skipped');
      assert.ok((await service.notifications()).some(item => item.detail.text.includes('围栏检查失败')));

      now = new Date(planned);
      await worker.tick();
      const [tomorrow] = await service.runs(scheduleId);
      assert.equal(tomorrow.schedule_version, 2);
      const lateChange = await service.makeProposal({ ...create('pt-leaves-001'), scheduleId, baseVersion: 2 });
      await service.confirm(lateChange.id);
      offline = true;
      now = new Date(+tomorrow.planned_at - 60_000);
      await worker.tick();
      assert.equal((await service.get(scheduleId)).state, 'updating');
      now = new Date(tomorrow.planned_at);
      await worker.tick();
      const slotRuns = (await service.runs(scheduleId)).filter(run => run.slot_key === tomorrow.slot_key);
      assert.deepEqual(slotRuns.map(run => [run.id, run.state]), [[tomorrow.id, 'unknown']]);
      assert.ok((await service.notifications()).some(item => item.detail.text.includes('可能仍按旧内容执行')));
    } finally { await store.close(); }
  });

test('daily schedules skip a nonexistent local time and run a repeated local time once', () => {
  const gap = validateRecurrence({ cron: '30 2 * * *', timeZone: 'America/Los_Angeles', startsOn: '2027-03-14', endsOn: null });
  assert.equal(nextOccurrence(gap, new Date('2027-03-14T00:00:00Z')).toISOString(), '2027-03-15T09:30:00.000Z');
  const fold = validateRecurrence({ cron: '30 1 * * *', timeZone: 'America/Los_Angeles', startsOn: '2027-11-07', endsOn: null });
  const first = nextOccurrence(fold, new Date('2027-11-07T00:00:00Z'));
  assert.equal(first.toISOString(), '2027-11-07T08:30:00.000Z');
  assert.equal(nextOccurrence(fold, first).toISOString(), '2027-11-08T09:30:00.000Z');
});

test('scheduled explicit names stay bound across scope, alias and display-name changes', () => {
  const current = structuredClone(catalog);
  const prepared = prepareInspection({ timing: 'immediate', routeScopeArea: '默认区域1',
    route: { selectors: [{ mode: 'explicit', points: ['巡检点001-落叶'] }] }, detections: ['leaves'] }, current, 'dog-001');
  const config = { routeSnapshot: {}, command: prepared.command, params: { ...prepared.draft, routeScopeArea: '其他区域' } };
  Object.assign(current.points.find(p => p.id === 'pt-leaves-001'), { name: '新落叶点001', aliases: [] });
  assert.deepEqual(scheduledRoute(config, current, 'dog-001').locations.map(p => [p.point_id, p.name]), [['pt-leaves-001', '新落叶点001']]);
});

test('recurring selectors include new points, record changes once, and skip an empty route',
  { skip: !process.env.TEST_DATABASE_URL }, async () => {
    const store = await openScheduleStore(process.env.TEST_DATABASE_URL);
    const current = structuredClone(catalog);
    const loadCatalog = () => current;
    const service = scheduleService(store, current, true, 'Etc/UTC', loadCatalog);
    const first = new Date();
    first.setUTCDate(first.getUTCDate() + 45);
    first.setUTCHours(8, 0, 0, 0);
    let now = new Date(+first - 86400_000);
    const calls = [];
    const worker = scheduleWorker(store, { isReady: () => true, async call(_device, action, data) {
      if (action === 'create') calls.push(data);
      return { taskId: data.taskId, status: action === 'create' ? 'queued' : 'completed' };
    } }, () => now, loadCatalog);
    try {
      const route = { selectors: [{ mode: 'all', filters: { area: ['默认区域1'], detection: ['leaves'] } }] };
      const endsOn = new Date(+first + 30 * 86400_000).toISOString().slice(0, 10);
      const preview = await service.makeProposal({ deviceId: 'dog-001', recurrence: { cron: '0 8 * * *', timeZone: 'Etc/UTC',
        startsOn: first.toISOString().slice(0, 10), endsOn }, params: { route, detections: ['leaves'] } });
      assert.deepEqual(preview.details.points, ['巡检点001-落叶', '巡检点002-落叶']);
      assert.equal(preview.details.dynamicRoute, true);
      const extra = { ...current.points.find(p => p.id === 'pt-leaves-002'), id: 'pt-leaves-003', point_id: 'pt-leaves-003', name: '巡检点003-落叶', number: 'pt-leaves-003', aliases: ['003落叶'] };
      current.points.push(extra);
      const renewed = await service.confirm(preview.id);
      assert.ok(renewed.preview);
      assert.deepEqual(renewed.preview.details.points, ['巡检点001-落叶', '巡检点002-落叶', '巡检点003-落叶']);
      const { scheduleId } = await service.confirm(renewed.preview.id);
      current.points.splice(-1, 1);
      await worker.tick();
      assert.deepEqual((await service.runs(scheduleId))[0].route_snapshot.removed, ['巡检点003-落叶']);
      current.points.push(extra);
      now = new Date(first);
      await worker.tick();
      assert.deepEqual((await service.runs(scheduleId))[0].route_snapshot.added, ['巡检点003-落叶']);
      assert.deepEqual((await service.runs(scheduleId))[1].route_snapshot.resolved_points, ['pt-leaves-001', 'pt-leaves-002']);
      assert.deepEqual(calls.at(-1).points.map(point => point.pointId), ['pt-leaves-001', 'pt-leaves-002', 'pt-leaves-003']);
      now = new Date(+first + 86400_000);
      await worker.tick();
      assert.deepEqual((await service.runs(scheduleId))[0].route_snapshot.added, []);
      current.points.find(point => point.id === 'pt-leaves-002').status = 'disabled';
      now = new Date(+first + 2 * 86400_000);
      await worker.tick();
      assert.deepEqual((await service.runs(scheduleId))[0].route_snapshot.removed, ['巡检点002-落叶']);
      current.points.filter(point => point.capabilities?.includes('leaves')).forEach(point => { point.status = 'disabled'; });
      now = new Date(+first + 3 * 86400_000);
      await worker.tick();
      const [last] = await service.runs(scheduleId);
      assert.equal(last.state, 'skipped');
      assert.equal(last.reason, '当前没有可用点位');
      assert.ok(!calls.some(call => call.taskId === last.device_task_id));
      const { rows: notices } = await store.pool.query(`SELECT detail FROM inspection_schedule_audit
        WHERE schedule_id=$1 AND event='run_notice'`, [scheduleId]);
      assert.equal(notices.filter(item => item.detail.text.includes('新增点位：巡检点003-落叶')).length, 1);
      assert.ok(notices.some(item => item.detail.text.includes('任务未下发')));
      const rule = (await service.list()).find(item => item.id === scheduleId);
      assert.deepEqual(rule.config.params.route, route);
      assert.deepEqual(rule.currentPoints, []);
    } finally { await store.close(); }
  });

test('two-category recurrence classification, daily activation timing, and platform taskId format', () => {
  const dailyPermanent = validateRecurrence({ cron: '0 8 * * *', timeZone: 'Asia/Shanghai', startsOn: '2026-12-01', endsOn: null });
  assert.equal(dailyPermanent.isDaily, true);
  assert.equal(dailyPermanent.executeTime, '08:00');
  assert.equal(isDailyRecurrence(dailyPermanent), true);

  // Bounded daily rule ("12月每天晚上8点") is Category 2b (is_daily=false)
  const boundedDaily = validateRecurrence({ cron: '0 20 * * *', timeZone: 'Asia/Shanghai', startsOn: '2026-12-01', endsOn: '2026-12-31' });
  assert.equal(boundedDaily.isDaily, false);
  assert.equal(isDailyRecurrence(boundedDaily), false);

  // Weekday rule ("每周工作日") is Category 2b (is_daily=false)
  const weekdays = validateRecurrence({ cron: '0 9 * * 1-5', timeZone: 'Asia/Shanghai', startsOn: '2026-12-01', endsOn: null });
  assert.equal(weekdays.isDaily, false);
  assert.equal(isDailyRecurrence(weekdays), false);

  // Daily activation timing: startsOn <= today activates immediately; future startsOn activates 1 calendar day prior
  const todayNow = new Date('2026-12-01T02:00:00Z');
  assert.equal(dailyActivationTime(dailyPermanent, todayNow).toISOString(), todayNow.toISOString());
  const earlyNow = new Date('2026-11-25T02:00:00Z');
  assert.equal(dailyActivationTime(dailyPermanent, earlyNow).toISOString(), '2026-11-30T00:00:00.000Z');

  // Platform-generated taskId format & uniqueness
  const idA = generateAgentTaskId();
  const idB = generateAgentTaskId();
  assert.equal(isAgentTaskId(idA), true);
  assert.equal(isAgentTaskId(idB), true);
  assert.equal(idA.length, 36);
  assert.notEqual(idA, idB);
  assert.equal(isAgentTaskId('sys_12345'), false);
});

function createMockScheduleStore() {
  const schedules = new Map();
  const runs = new Map();
  const audits = [];

  async function query(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (/^(BEGIN|COMMIT|ROLLBACK|SELECT pg_advisory)/i.test(q)) return { rows: [] };
    if (q.startsWith('INSERT INTO inspection_schedule_audit')) {
      audits.push({ schedule_id: params[0], run_id: params[1], event: params[2], detail: params[3] });
      return { rows: [] };
    }
    if (q.startsWith('SELECT id FROM inspection_schedules s WHERE state IN')) {
      const now = params[0];
      const rows = [...schedules.values()].filter(s =>
        ['active', 'updating'].includes(s.state)
        || s.device_sync_state === 'cancel_pending'
        || (s.pending_skip_days?.length ?? 0) > 0
        || [...runs.values()].some(r => r.schedule_id === s.id && !r.execution_key
          && ['dispatched', 'running', 'cancel_pending', 'unknown'].includes(r.state) && +new Date(r.next_action_at) <= +now)
      ).map(s => ({ id: s.id }));
      return { rows };
    }
    if (q === 'SELECT * FROM inspection_schedules WHERE id=$1') {
      const row = schedules.get(params[0]);
      return { rows: row ? [structuredClone(row)] : [] };
    }
    if (q.startsWith('SELECT id FROM inspection_schedules WHERE device_id=$1 AND is_daily AND device_task_id=$2')) {
      const row = [...schedules.values()].find(s => s.device_id === params[0] && s.is_daily && s.device_task_id === params[1]);
      return { rows: row ? [{ id: row.id }] : [] };
    }
    if (q.startsWith('SELECT r.schedule_id,r.id FROM inspection_schedule_runs r')) {
      const row = [...runs.values()].find(r => {
        const s = schedules.get(r.schedule_id);
        return s?.device_id === params[0] && !r.execution_key && (r.device_task_id === params[1] || r.id === params[2]);
      });
      return { rows: row ? [{ schedule_id: row.schedule_id, id: row.id }] : [] };
    }
    if (q === 'SELECT * FROM inspection_schedule_runs WHERE id=$1') {
      const row = runs.get(params[0]);
      return { rows: row ? [structuredClone(row)] : [] };
    }
    if (q.startsWith("SELECT * FROM inspection_schedule_runs WHERE schedule_id=$1 AND state='cancel_pending'")) {
      const rows = [...runs.values()].filter(r => r.schedule_id === params[0] && r.state === 'cancel_pending'
        && !r.execution_key && +new Date(r.next_action_at) <= +params[1]);
      return { rows: rows.map(r => structuredClone(r)) };
    }
    if (q.startsWith("SELECT 1 FROM inspection_schedule_runs WHERE schedule_id=$1 AND state='cancel_pending'")) {
      const has = [...runs.values()].some(r => r.schedule_id === params[0] && r.state === 'cancel_pending' && !r.execution_key);
      return { rows: has ? [{ '?column?': 1 }] : [] };
    }
    if (q.startsWith('SELECT * FROM inspection_schedule_runs WHERE schedule_id=$1 AND next_action_at<=$2')) {
      const rows = [...runs.values()].filter(r => r.schedule_id === params[0] && !r.execution_key
        && ['pending_dispatch', 'dispatching', 'dispatched', 'running', 'unknown'].includes(r.state)
        && +new Date(r.next_action_at) <= +params[1]);
      return { rows: rows.map(r => structuredClone(r)) };
    }
    if (q.startsWith('UPDATE inspection_schedules SET pending_cancel_task_id=NULL')) {
      const s = schedules.get(params[0]);
      if (s) { s.pending_cancel_task_id = null; s.pending_cancel_reason = null; s.device_sync_state = params[1]; }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE inspection_schedules SET pending_skip_days=array_remove')) {
      const s = schedules.get(params[0]);
      if (s) s.pending_skip_days = (s.pending_skip_days ?? []).filter(d => d !== params[1]);
      return { rows: [] };
    }
    if (q.startsWith("UPDATE inspection_schedules SET device_task_id=$2,device_sync_state='synced'")) {
      const s = schedules.get(params[0]);
      if (s) { s.device_task_id = params[1]; s.device_sync_state = 'synced'; s.failures = 0; }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE inspection_schedules SET device_task_id=$2 WHERE id=$1')) {
      const s = schedules.get(params[0]);
      if (s) s.device_task_id = params[1];
      return { rows: [] };
    }
    if (q.startsWith("UPDATE inspection_schedules SET state='active' WHERE id=$1")) {
      const s = schedules.get(params[0]);
      if (s) s.state = 'active';
      return { rows: [] };
    }
    if (q.startsWith("UPDATE inspection_schedules SET state='expired' WHERE id=$1")) {
      const s = schedules.get(params[0]);
      if (s) s.state = 'expired';
      return { rows: [] };
    }
    if (q.startsWith('UPDATE inspection_schedules SET next_planned_at=$2 WHERE id=$1')) {
      const s = schedules.get(params[0]);
      if (s) s.next_planned_at = params[1];
      return { rows: [] };
    }
    if (q.startsWith('UPDATE inspection_schedules SET failures=0 WHERE id=$1')) {
      const s = schedules.get(params[0]);
      if (s) s.failures = 0;
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO inspection_schedule_runs (id,schedule_id,schedule_version,planned_at,slot_key,state,command,next_action_at,reason,route_snapshot,device_task_id)')) {
      const [id, schedule_id, schedule_version, planned_at, slot_key, state, command, next_action_at, reason, route_snapshot, device_task_id] = params;
      if ([...runs.values()].some(r => r.slot_key === slot_key && ['completed', 'failed', 'skipped', 'missed'].includes(r.state))) {
        return { rows: [] };
      }
      runs.set(id, { id, schedule_id, schedule_version, planned_at, slot_key, state, command, next_action_at,
        attempts: 0, cancel_attempts: 0, uncertain: false, reason, cancel_reason: null, route_snapshot, device_task_id,
        execution_key: null, progress: null, results: null, alarms: null, dispatched_at: null });
      return { rows: [{ id }] };
    }
    if (q.startsWith('INSERT INTO inspection_schedule_runs(id,schedule_id,schedule_version,planned_at,slot_key,state, command,next_action_at,reason,device_task_id,execution_key')) {
      const [id, schedule_id, schedule_version, planned_at, slot_key, state, command, reason, device_task_id, progress, results, alarms, started_at, finished_at] = params;
      const existing = [...runs.values()].find(r => r.schedule_id === schedule_id && r.execution_key === slot_key);
      if (existing) {
        Object.assign(existing, { state, reason: reason ?? existing.reason, progress: progress ?? existing.progress,
          results: results ? JSON.parse(results) : existing.results, alarms: alarms ? JSON.parse(alarms) : existing.alarms,
          started_at: started_at ?? existing.started_at, finished_at: finished_at ?? existing.finished_at });
        return { rows: [{ id: existing.id }] };
      }
      runs.set(id, { id, schedule_id, schedule_version, planned_at, slot_key, state, command, reason, device_task_id,
        execution_key: slot_key, progress, results: results ? JSON.parse(results) : null, alarms: alarms ? JSON.parse(alarms) : null,
        started_at, finished_at });
      return { rows: [{ id }] };
    }
    if (q.startsWith("UPDATE inspection_schedule_runs SET state='dispatching'")) {
      const r = runs.get(params[0]);
      if (r) { r.state = 'dispatching'; r.uncertain = true; r.attempts += 1; r.next_action_at = params[1]; r.device_task_id = params[2]; }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE inspection_schedule_runs SET dispatched_at=COALESCE')) {
      const r = runs.get(params[0]);
      if (r) { r.dispatched_at ??= new Date(); r.uncertain = false; }
      return { rows: [] };
    }
    if (q.startsWith("UPDATE inspection_schedule_runs SET state='superseded'")) return { rows: [] };
    if (q.startsWith('UPDATE inspection_schedule_runs SET state=$2, reason=$3, next_action_at=$4')) {
      const r = runs.get(params[0]);
      if (r) { r.state = params[1]; r.reason = params[2]; r.next_action_at = params[3]; }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE inspection_schedule_runs SET progress=COALESCE')) {
      const r = runs.get(params[0]);
      if (r) {
        if (params[1] != null) r.progress = params[1];
        if (params[2] != null) r.results = JSON.parse(params[2]);
        if (params[3] != null) r.alarms = JSON.parse(params[3]);
      }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE inspection_schedule_runs SET cancel_attempts=cancel_attempts+1')) {
      const r = runs.get(params[0]);
      if (r) r.cancel_attempts += 1;
      return { rows: [] };
    }
    if (q.startsWith("UPDATE inspection_schedule_runs SET state='cancelled',updated_at=now() WHERE schedule_id=$1 AND execution_key=$2")) {
      const r = [...runs.values()].find(item => item.schedule_id === params[0] && item.execution_key === params[1]);
      if (r) r.state = 'cancelled';
      return { rows: [] };
    }
    if (q.startsWith('UPDATE inspection_schedule_runs SET next_action_at=$2 WHERE id=$1')) {
      const r = runs.get(params[0]);
      if (r) r.next_action_at = params[1];
      return { rows: [] };
    }
    if (q.startsWith('DELETE FROM inspection_schedule_proposals') || q.startsWith('DELETE FROM inspection_requests')) return { rows: [] };
    throw new Error(`Unhandled mock SQL: ${q}`);
  }

  return {
    schedules, runs, audits,
    pool: { query },
    locked: async (_id, fn) => fn({ query })
  };
}

test('Category 1 daily schedule dispatches once at activation, supports skip-once vs cancel-all, and archives task-events', async () => {
  const mock = createMockScheduleStore();
  const calls = [];
  const device = {
    isReady: () => true,
    async call(_deviceId, action, data) {
      calls.push({ action, data });
      if (action === 'create') return { taskId: data.taskId, status: 'accepted' };
      if (action === 'cancel') return { taskId: data.taskId, status: 'canceled', cancel_scope: data.cancel_scope };
      throw new Error(`Unexpected action ${action}`);
    }
  };
  const timing = validateRecurrence({ cron: '0 8 * * *', timeZone: 'Asia/Shanghai', startsOn: '2026-12-05', endsOn: null });
  const ruleId = '11111111-1111-4111-8111-111111111111';
  const taskId = generateAgentTaskId();
  mock.schedules.set(ruleId, {
    id: ruleId, device_id: 'dog-001', version: 1, state: 'active', is_daily: true,
    device_task_id: taskId, device_sync_state: 'pending_sync', pending_cancel_task_id: null,
    pending_skip_days: [], blocked_days: [], failures: 0,
    next_planned_at: new Date('2026-12-05T00:00:00Z'),
    config: { timing, is_daily: true, command: { points: [{ pointId: 'pt-window-001', lng: 117.223005, lat: 39.085699, detections: ['window'] }], global_detections: [], count: 1, priority: 'normal' } }
  });

  // 1. Before startsOn - 1d: must NOT dispatch early
  let now = new Date('2026-12-01T00:00:00Z');
  const worker = scheduleWorker(mock, device, () => now);
  await worker.tick();
  assert.equal(calls.length, 0);

  // 2. At startsOn - 1d (2026-12-04 08:00 +08:00 = 00:00Z): dispatches ONCE with is_daily: true and NO run_id
  now = new Date('2026-12-04T00:00:00Z');
  await worker.tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, 'create');
  assert.equal(calls[0].data.taskId, taskId);
  assert.equal(calls[0].data.is_daily, true);
  assert.equal(calls[0].data.execute_time, '08:00');
  assert.equal(calls[0].data.source_id, AGENT_SOURCE_ID);
  assert.equal(calls[0].data.run_id, undefined);
  assert.equal(mock.schedules.get(ruleId).device_sync_state, 'synced');

  // Subsequent ticks must NOT create per-day pre-dispatch runs
  now = new Date('2026-12-05T00:00:00Z');
  await worker.tick();
  assert.equal(calls.length, 1);

  // 3. Skip single day (cancel_scope: 'once') keeps rule active and updates skip row to cancelled
  const skipKey = `${taskId}:skip:2026-12-06`;
  mock.schedules.get(ruleId).pending_skip_days.push('2026-12-06');
  mock.runs.set('skip-row-1', { id: 'skip-row-1', schedule_id: ruleId, execution_key: skipKey, state: 'cancel_pending' });
  await worker.tick();
  assert.deepEqual(calls.at(-1), { action: 'cancel', data: { taskId, cancel_scope: 'once', date: '2026-12-06' } });
  assert.equal(mock.schedules.get(ruleId).state, 'active');
  assert.equal(mock.schedules.get(ruleId).pending_skip_days.length, 0);
  assert.equal(mock.runs.get('skip-row-1').state, 'cancelled');

  // 4. Async task-event archives daily execution into inspection_schedule_runs data area
  await worker.onResult('dog-001', {
    taskId, status: 'completed', executed_at: '2026-12-05T08:00:00+08:00', results: ['第 1 站 巡检点001-窗户：窗户已关闭']
  });
  const archived = [...mock.runs.values()].find(r => r.execution_key?.includes('2026-12-05'));
  assert.ok(archived);
  assert.equal(archived.state, 'completed');
  assert.deepEqual(archived.results, ['第 1 站 巡检点001-窗户：窗户已关闭']);

  // 5. Whole-rule cancel sends cancel_scope: 'all'
  const rule = mock.schedules.get(ruleId);
  rule.state = 'deleted';
  rule.pending_cancel_task_id = taskId;
  rule.device_sync_state = 'cancel_pending';
  await worker.tick();
  assert.deepEqual(calls.at(-1), { action: 'cancel', data: { taskId, cancel_scope: 'all' } });
  assert.equal(mock.schedules.get(ruleId).device_sync_state, 'cancelled');
});

test('Category 2b non-daily schedule pre-dispatches with unique taskId per run, reconciles with limit=1, and stops after endsOn', async () => {
  const mock = createMockScheduleStore();
  const calls = [];
  const device = {
    isReady: () => true,
    async call(_deviceId, action, data) {
      calls.push({ action, data });
      if (action === 'create') return { taskId: data.taskId, status: 'queued' };
      if (action === 'status') return { taskId: data.taskId, status: 'completed', results: ['巡检点001-落叶正常'], progress: 100 };
      if (action === 'cancel') return { taskId: data.taskId, status: 'canceled' };
      throw new Error(`Unexpected action ${action}`);
    }
  };
  const timing = validateRecurrence({ cron: '0 20 * * *', timeZone: 'Etc/UTC', startsOn: '2026-12-30', endsOn: '2026-12-31' });
  const ruleId = '22222222-2222-4222-8222-222222222222';
  mock.schedules.set(ruleId, {
    id: ruleId, device_id: 'dog-001', version: 1, state: 'active', is_daily: false,
    device_task_id: null, device_sync_state: null, pending_cancel_task_id: null,
    pending_skip_days: [], blocked_days: [], failures: 0,
    next_planned_at: new Date('2026-12-30T20:00:00Z'),
    config: { timing, is_daily: false, command: { points: [{ pointId: 'pt-leaves-001', lng: 117.221985, lat: 39.085628, detections: ['leaves'] }], global_detections: [], count: 1, priority: 'normal' } }
  });

  // 1. Dec 29 20:00Z -> pre-dispatches Dec 30 run with unique agt_ taskId
  let now = new Date('2026-12-29T20:00:00Z');
  const worker = scheduleWorker(mock, device, () => now);
  await worker.tick();
  const run1 = [...mock.runs.values()][0];
  assert.ok(isAgentTaskId(run1.device_task_id));
  assert.equal(calls[0].action, 'create');
  assert.equal(calls[0].data.taskId, run1.device_task_id);
  assert.equal(calls[0].data.is_daily, false);
  assert.equal(calls[0].data.execute_time, undefined);
  assert.equal(calls[0].data.source_id, AGENT_SOURCE_ID);
  assert.equal(calls[0].data.run_id, undefined);

  // 2. Dec 30 20:00Z -> pre-dispatches Dec 31 run (different taskId) AND reconciles Dec 30 run with limit=1
  now = new Date('2026-12-30T20:00:00Z');
  await worker.tick();
  const allRuns = [...mock.runs.values()];
  assert.equal(allRuns.length, 2);
  assert.notEqual(allRuns[0].device_task_id, allRuns[1].device_task_id);
  const statusCall = calls.find(c => c.action === 'status');
  assert.deepEqual(statusCall.data, { taskId: run1.device_task_id, limit: 1 });
  assert.equal(mock.runs.get(run1.id).state, 'completed');
  assert.deepEqual(mock.runs.get(run1.id).results, ['巡检点001-落叶正常']);

  // 3. Jan 1 -> rule expires naturally without calling cancel on device
  const callsBeforeExpiry = calls.length;
  now = new Date('2027-01-01T00:00:00Z');
  await worker.tick();
  assert.equal(mock.schedules.get(ruleId).state, 'expired');
  assert.equal(calls.slice(callsBeforeExpiry).some(c => c.action === 'cancel'), false);
});

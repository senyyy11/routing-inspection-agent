import assert from 'node:assert/strict';
import test from 'node:test';
import { nextOccurrence, sendTime, validateRecurrence } from '../backend/schedule-time.js';
import { openScheduleStore } from '../backend/schedule-store.js';
import { scheduledRoute, scheduleService } from '../backend/schedules.js';
import { prepareInspection } from '../core/workflow.js';
import { scheduleWorker } from '../backend/schedule-worker.js';
import { catalog } from '../backend/catalog.js';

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
    const recurrence = { cron: '0 8 * * *', timeZone: 'Etc/UTC', startsOn, endsOn: null };
    let now = new Date(+planned - 86400_000);
    let offline = false;
    const calls = [];
    const device = {
      isReady: () => true,
      async call(_deviceId, action, data) {
        calls.push({ action, data });
        if (action === 'cancel_pending' && offline) throw new Error('offline');
        if (action === 'cancel_pending') return { status: 'cancelled', run_id: data.run_id };
        return { status: action === 'create' ? 'queued' : 'unknown', taskId: data.run_id };
      }
    };
    const worker = scheduleWorker(store, device, () => now);
    const create = point => ({ deviceId: 'dog-001', recurrence, params: { points: [{ point }] } });
    try {
      const proposal = await service.makeProposal(create('p2'));
      assert.equal((await service.list()).length, 0);
      const { scheduleId } = await service.confirm(proposal.id);
      await assert.rejects(service.confirm(proposal.id), { status: 409 });
      await Promise.all([worker.tick(), worker.tick()]);
      const [old] = await service.runs(scheduleId);
      assert.equal(old.state, 'dispatched');
      assert.equal(calls.filter(call => call.action === 'create').length, 1);
      const change = await service.makeProposal({ ...create('p6'), scheduleId, baseVersion: 1 });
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
      assert.equal(replacement.command.points[0].pointId, 'p6');
      assert.deepEqual(calls.slice(-2).map(call => [call.action, call.data.run_id]),
        [['cancel_pending', old.id], ['create', replacement.id]]);
      await worker.onResult('dog-001', { run_id: old.id, status: 'completed' });
      const [currentRun, historical] = await service.runs(scheduleId);
      assert.equal(currentRun.state, 'dispatched');
      assert.equal(historical.late_result.state, 'completed');
      await worker.onResult('dog-001', { run_id: replacement.id, status: 'skipped', reason: '围栏检查失败' });
      assert.equal((await service.runs(scheduleId))[0].state, 'skipped');
      assert.ok((await service.notifications()).some(item => item.detail.text.includes('围栏检查失败')));

      now = new Date(planned);
      await worker.tick();
      const [tomorrow] = await service.runs(scheduleId);
      assert.equal(tomorrow.schedule_version, 2);
      const lateChange = await service.makeProposal({ ...create('p2'), scheduleId, baseVersion: 2 });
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
  const prepared = prepareInspection({ timing: 'immediate', routeScopeArea: '东区',
    route: { selectors: [{ mode: 'explicit', points: ['咖啡厅'] }] } }, current, 'dog-001');
  const config = { routeSnapshot: {}, command: prepared.command, params: { ...prepared.draft, routeScopeArea: '西区' } };
  Object.assign(current.points[0], { name: '东区咖啡馆', aliases: [] });
  assert.deepEqual(scheduledRoute(config, current, 'dog-001').locations.map(p => [p.point_id, p.name]), [['p1', '东区咖啡馆']]);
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
      return { run_id: data.run_id, status: action === 'create' ? 'queued' : 'completed' };
    } }, () => now, loadCatalog);
    try {
      const route = { selectors: [{ mode: 'all', filters: { area: ['南区'] } }] };
      const preview = await service.makeProposal({ deviceId: 'dog-001', recurrence: { cron: '0 8 * * *', timeZone: 'Etc/UTC',
        startsOn: first.toISOString().slice(0, 10), endsOn: null }, params: { route } });
      assert.deepEqual(preview.details.points, ['南门', '停车区']);
      assert.equal(preview.details.dynamicRoute, true);
      const p9 = { ...current.points[6], id: 'p9', point_id: 'p9', name: '充电桩区', detection: 'smoke', number: '9号点' };
      current.points.push(p9);
      const renewed = await service.confirm(preview.id);
      assert.ok(renewed.preview);
      assert.deepEqual(renewed.preview.details.points, ['南门', '停车区', '充电桩区']);
      const { scheduleId } = await service.confirm(renewed.preview.id);
      current.points.splice(-1, 1);
      await worker.tick();
      assert.deepEqual((await service.runs(scheduleId))[0].route_snapshot.removed, ['充电桩区']);
      current.points.push(p9);
      now = new Date(first);
      await worker.tick();
      assert.deepEqual((await service.runs(scheduleId))[0].route_snapshot.added, ['充电桩区']);
      assert.deepEqual((await service.runs(scheduleId))[1].route_snapshot.resolved_points, ['p6', 'p7']);
      assert.deepEqual(calls.at(-1).points.map(point => point.pointId), ['p6', 'p7', 'p9']);
      now = new Date(+first + 86400_000);
      await worker.tick();
      assert.deepEqual((await service.runs(scheduleId))[0].route_snapshot.added, []);
      current.points.find(point => point.id === 'p7').status = 'disabled';
      now = new Date(+first + 2 * 86400_000);
      await worker.tick();
      assert.deepEqual((await service.runs(scheduleId))[0].route_snapshot.removed, ['停车区']);
      current.points.filter(point => point.area === '南区').forEach(point => { point.status = 'disabled'; });
      now = new Date(+first + 3 * 86400_000);
      await worker.tick();
      const [last] = await service.runs(scheduleId);
      assert.equal(last.state, 'skipped');
      assert.equal(last.reason, '当前没有可用点位');
      assert.ok(!calls.some(call => call.run_id === last.id));
      const { rows: notices } = await store.pool.query(`SELECT detail FROM inspection_schedule_audit
        WHERE schedule_id=$1 AND event='run_notice'`, [scheduleId]);
      assert.equal(notices.filter(item => item.detail.text.includes('新增点位：充电桩区')).length, 1);
      assert.ok(notices.some(item => item.detail.text.includes('任务未下发')));
      const rule = (await service.list()).find(item => item.id === scheduleId);
      assert.deepEqual(rule.config.params.route, route);
      assert.deepEqual(rule.currentPoints, []);
    } finally { await store.close(); }
  });

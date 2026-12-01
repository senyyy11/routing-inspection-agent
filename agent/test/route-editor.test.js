import assert from 'node:assert/strict';
import test from 'node:test';
import { catalog, catalogPoint } from '../backend/catalog.js';
import { scheduledRoute, scheduleService } from '../backend/schedule/schedules.js';
import { checkEditConsistency, editRoute, validRouteEdit } from '../agent/route/route-editor.js';
import { expandRoute } from '../agent/route/route-selector.js';
import { planRouteEdit } from '../agent/draft/workflow.js';

const original = ['p1', 'p2', 'p5', 'p6', 'p7'];
const move = (points, where) => ({ op: 'move', points, where });
const insert = (points, where) => ({ op: 'insert', points, where });
const remove = (...points) => ({ op: 'remove', points });
const replace = (from, ...to) => ({ op: 'replace', from, to });

test('route editing applies ordered operations and preserves unmentioned stops', () => {
  for (const [operations, expected] of [
    [[move(['东门', '连廊', '咖啡厅'], 'front')], ['p2', 'p5', 'p1', 'p6', 'p7']],
    [[move(['连廊', '东门'], 'front')], ['p5', 'p2', 'p1', 'p6', 'p7']],
    [[move(['南门'], 'front')], ['p6', 'p1', 'p2', 'p5', 'p7']],
    [[move(['连廊'], { before: '咖啡厅' })], ['p5', 'p1', 'p2', 'p6', 'p7']],
    [[move(['转角咖啡'], { after: '停车区' })], ['p2', 'p5', 'p6', 'p7', 'p1']],
    [[insert(['北楼'], { after: '连廊' })], ['p1', 'p2', 'p5', 'p8', 'p6', 'p7']],
    [[insert(['北楼'], 'front')], ['p8', ...original]],
    [[insert(['北楼'], 'end')], [...original, 'p8']],
    [[remove('转角咖啡')], ['p2', 'p5', 'p6', 'p7']],
    [[replace('南门', '广场')], ['p1', 'p2', 'p5', 'p3', 'p7']],
    [[replace('南门', '广场', '仓库')], ['p1', 'p2', 'p5', 'p3', 'p4', 'p7']],
    [[remove('停车区'), insert(['北楼'], 'end'), move(['东门'], 'front')], ['p2', 'p1', 'p5', 'p6', 'p8']]
  ]) assert.deepEqual(editRoute(original, operations, catalog).points, expected);
  assert.equal(editRoute(original, [move(['停车区'], 'end')], catalog).unchanged, true);
  assert.deepEqual(editRoute(original, [move(['咖啡厅'], 'front')], catalog, { area: '西区' }).points, original);
});

test('invalid route edits fail atomically and expose the failing step', () => {
  for (const [ops, code] of [
    [[move(['东门'], 'front'), remove('仓库')], 'POINT_NOT_IN_ROUTE'],
    [[remove(...original)], 'EMPTY_SELECTION'],
    [[move(['东门'], { before: '东门' })], 'INVALID_ANCHOR'],
    [[insert(['东门'], 'end')], 'POINT_ALREADY_IN_ROUTE'],
    [[move(['门'], 'front')], 'POINT_AMBIGUOUS']
  ]) assert.equal(editRoute(Object.freeze([...original]), ops, catalog).error.code, code);
  assert.match(editRoute(original, [move(['东门'], 'front'), remove('仓库')], catalog).error.text, /第 2 步.*仓库/);
  assert.deepEqual(editRoute(original, [move(['门'], 'front')], catalog).error.candidates.map(p => p.name), ['东门', '南门']);
  assert.equal(editRoute(original, [insert(['咖啡厅'], 'front')], catalog, { area: '南区' }).error.code, 'POINT_OUT_OF_SCOPE');
  assert.equal(editRoute(original, [move(['仓库'], 'front')], catalog).error.missing, '仓库');
  assert.equal(validRouteEdit([move(['东门'], { before: '南门', after: '仓库' })]), false);
});

test('consistency rejects omitted stops and contradictory explicit selectors by resolved identity', () => {
  assert.equal(checkEditConsistency(original, [remove('p1')], ['p5', 'p6', 'p7']), false);
  assert.equal(checkEditConsistency(original, [insert(['p8'], 'end')], original), false);
  assert.equal(checkEditConsistency(original, [move(['p2'], 'front'), remove('p2')], ['p1', 'p5', 'p6', 'p7']), false);
  const explicit = { mode: 'explicit', points: ['咖啡厅'] };
  assert.equal(expandRoute({ selectors: [explicit], exclude: ['转角咖啡'] }, catalog, 'dog-001').error.code, 'ROUTE_SELF_CONTRADICTION');
  assert.equal(expandRoute({ selectors: [{ mode: 'all' }], exclude: ['停车区'] }, catalog, 'dog-001').points.length, 7);
});

test('edited schedule previews fixed points and runtime skips disabled points without including new points', async () => {
  const route = { selectors: [{ mode: 'all', filters: { area: ['南区'] } }] };
  const change = planRouteEdit({ route }, { route_edit: [remove('停车区')] }, catalog, 'dog-001');
  const service = scheduleService({}, catalog, true);
  const proposal = await service.propose({ deviceId: 'dog-001', recurrence: {
    cron: '0 8 * * *', timeZone: 'Asia/Shanghai', startsOn: '2099-01-01', endsOn: null
  }, params: change });
  assert.equal(proposal.details.fixedRoute, true);
  assert.equal(proposal.config.params.routeState.origin, 'edited');
  const point = catalogPoint({ ...catalog.points[5], point_id: 'p9', name: '充电桩区', aliases: [] });
  const expanded = { ...catalog, points: [...catalog.points, point] };
  assert.deepEqual(scheduledRoute(proposal.config, expanded, 'dog-001').command.points.map(p => p.pointId), ['p6']);
  expanded.points = expanded.points.map(p => p.id === 'p6' ? { ...p, status: 'disabled' } : p);
  assert.match(scheduledRoute(proposal.config, expanded, 'dog-001').text, /没有可用点位/);
  const declared = await service.propose({ deviceId: 'dog-001', recurrence: {
    cron: '0 8 * * *', timeZone: 'Asia/Shanghai', startsOn: '2099-01-01', endsOn: '2099-12-31' }, params: { route } });
  assert.equal(declared.details.dynamicRoute, true);
  assert.equal(declared.details.isDaily, false);
  const daily = await service.propose({ deviceId: 'dog-001', recurrence: proposal.config.timing, params: { route } });
  assert.equal(daily.details.isDaily, true);
  assert.equal(daily.details.dynamicRoute, false);
  assert.ok(daily.details.notices.some(notice => notice.code === 'DAILY_STATIC_ROUTE'));
  assert.deepEqual(scheduledRoute(declared.config, expanded, 'dog-001').command.points.map(p => p.pointId), ['p7', 'p9']);
});

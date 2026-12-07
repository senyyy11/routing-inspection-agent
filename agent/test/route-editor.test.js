import assert from 'node:assert/strict';
import test from 'node:test';
import { catalog, catalogPoint } from '../backend/catalog.js';
import { scheduledRoute, scheduleService } from '../backend/schedule/schedules.js';
import { checkEditConsistency, editRoute, validRouteEdit } from '../agent/route/route-editor.js';
import { expandRoute } from '../agent/route/route-selector.js';
import { planRouteEdit } from '../agent/draft/workflow.js';

// 1-3: 咖啡厅, 2-3: 篮球场过道, 3-3: 国旗杆, 4-3: 东门, 5-3: 北门
const original = ['1-3', '4-3', '2-3', '5-3', '3-3'];
const move = (points, where) => ({ op: 'move', points, where });
const insert = (points, where) => ({ op: 'insert', points, where });
const remove = (...points) => ({ op: 'remove', points });
const replace = (from, ...to) => ({ op: 'replace', from, to });

test('route editing applies ordered operations and preserves unmentioned stops', () => {
  for (const [operations, expected] of [
    [[move(['东门', '篮球场过道', '咖啡厅'], 'front')], ['4-3', '2-3', '1-3', '5-3', '3-3']],
    [[move(['篮球场过道', '东门'], 'front')], ['2-3', '4-3', '1-3', '5-3', '3-3']],
    [[move(['北门'], 'front')], ['5-3', '1-3', '4-3', '2-3', '3-3']],
    [[move(['篮球场过道'], { before: '咖啡厅' })], ['2-3', '1-3', '4-3', '5-3', '3-3']],
    [[move(['咖啡厅'], { after: '国旗杆' })], ['4-3', '2-3', '5-3', '3-3', '1-3']],
    [[insert(['105号楼南侧西'], { after: '篮球场过道' })], ['1-3', '4-3', '2-3', '1-1', '5-3', '3-3']],
    [[insert(['105号楼南侧西'], 'front')], ['1-1', ...original]],
    [[insert(['105号楼南侧西'], 'end')], [...original, '1-1']],
    [[remove('咖啡厅')], ['4-3', '2-3', '5-3', '3-3']],
    [[replace('北门', '106号楼北侧西')], ['1-3', '4-3', '2-3', '1-2', '3-3']],
    [[replace('北门', '106号楼北侧西', '106号楼北侧中')], ['1-3', '4-3', '2-3', '1-2', '2-2', '3-3']],
    [[remove('国旗杆'), insert(['105号楼南侧西'], 'end'), move(['东门'], 'front')], ['4-3', '1-3', '2-3', '5-3', '1-1']]
  ]) assert.deepEqual(editRoute(original, operations, catalog).points, expected);
  assert.equal(editRoute(original, [move(['国旗杆'], 'end')], catalog).unchanged, true);
  assert.deepEqual(editRoute(original, [move(['咖啡厅'], 'front')], catalog, { area: '106号楼' }).points, original);
});

test('invalid route edits fail atomically and expose the failing step', () => {
  for (const [ops, code] of [
    [[move(['东门'], 'front'), remove('106号楼北侧西')], 'POINT_NOT_IN_ROUTE'],
    [[remove(...original)], 'EMPTY_SELECTION'],
    [[move(['东门'], { before: '东门' })], 'INVALID_ANCHOR'],
    [[insert(['东门'], 'end')], 'POINT_ALREADY_IN_ROUTE'],
    [[move(['门'], 'front')], 'POINT_AMBIGUOUS']
  ]) assert.equal(editRoute(Object.freeze([...original]), ops, catalog).error.code, code);
  assert.match(editRoute(original, [move(['东门'], 'front'), remove('106号楼北侧西')], catalog).error.text, /第 2 步.*106号楼北侧西/);
  assert.deepEqual(editRoute(original, [move(['门'], 'front')], catalog).error.candidates.map(p => p.name), ['东门', '北门']);
  assert.equal(editRoute(original, [insert(['咖啡厅'], 'front')], catalog, { area: '106号楼' }).error.code, 'POINT_OUT_OF_SCOPE');
  assert.equal(editRoute(original, [move(['106号楼北侧西'], 'front')], catalog).error.missing, '106号楼北侧西');
  assert.equal(validRouteEdit([move(['东门'], { before: '北门', after: '国旗杆' })]), false);
});

test('consistency rejects omitted stops and contradictory explicit selectors by resolved identity', () => {
  assert.equal(checkEditConsistency(original, [remove('1-3')], ['2-3', '5-3', '3-3']), false);
  assert.equal(checkEditConsistency(original, [insert(['1-1'], 'end')], original), false);
  assert.equal(checkEditConsistency(original, [move(['4-3'], 'front'), remove('4-3')], ['1-3', '2-3', '5-3', '3-3']), false);
  const explicit = { mode: 'explicit', points: ['咖啡厅'] };
  assert.equal(expandRoute({ selectors: [explicit], exclude: ['咖啡店'] }, catalog, 'dog-001').error.code, 'ROUTE_SELF_CONTRADICTION');
  assert.equal(expandRoute({ selectors: [{ mode: 'all' }], exclude: ['国旗杆'] }, catalog, 'dog-001').points.length, 13);
});

test('edited schedule previews fixed points and runtime skips disabled points without including new points', async () => {
  const route = { selectors: [{ mode: 'all', filters: { area: ['喷泉'] } }] };
  const change = planRouteEdit({ route }, { route_edit: [remove('国旗杆')] }, catalog, 'dog-001');
  const service = scheduleService({}, catalog, true);
  const proposal = await service.propose({ deviceId: 'dog-001', recurrence: {
    cron: '0 8 * * *', timeZone: 'Asia/Shanghai', startsOn: '2099-01-01', endsOn: null
  }, params: change });
  assert.equal(proposal.details.fixedRoute, true);
  assert.equal(proposal.config.params.routeState.origin, 'edited');
  const baseFountain = catalog.points.find(p => p.point_id === '3-3');
  const point = catalogPoint({ ...baseFountain, point_id: '9-3', number: '9-3', name: '喷泉南侧', aliases: [] });
  const expanded = { ...catalog, points: [...catalog.points, point] };
  assert.deepEqual(scheduledRoute(proposal.config, expanded, 'dog-001').command.points.map(p => p.pointId), ['2-3']);
  expanded.points = expanded.points.map(p => p.id === '2-3' ? { ...p, status: 'disabled' } : p);
  assert.match(scheduledRoute(proposal.config, expanded, 'dog-001').text, /没有可用点位/);
  const declared = await service.propose({ deviceId: 'dog-001', recurrence: {
    cron: '0 8 * * *', timeZone: 'Asia/Shanghai', startsOn: '2099-01-01', endsOn: '2099-12-31' }, params: { route } });
  assert.equal(declared.details.dynamicRoute, true);
  assert.equal(declared.details.isDaily, false);
  const daily = await service.propose({ deviceId: 'dog-001', recurrence: proposal.config.timing, params: { route } });
  assert.equal(daily.details.isDaily, true);
  assert.equal(daily.details.dynamicRoute, false);
  assert.ok(daily.details.notices.some(notice => notice.code === 'DAILY_STATIC_ROUTE'));
  assert.deepEqual(scheduledRoute(declared.config, expanded, 'dog-001').command.points.map(p => p.pointId), ['3-3', '9-3']);
});

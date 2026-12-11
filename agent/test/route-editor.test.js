import assert from 'node:assert/strict';
import test from 'node:test';
import { catalog, catalogPoint } from '../backend/catalog.js';
import { scheduledRoute, scheduleService } from '../backend/schedule/schedules.js';
import { checkEditConsistency, editRoute, validRouteEdit } from '../agent/route/route-editor.js';
import { expandRoute } from '../agent/route/route-selector.js';
import { planRouteEdit } from '../agent/draft/workflow.js';

// pt-window-001: 巡检点001-窗户, pt-window-002: 巡检点002-窗户, pt-leaves-001: 巡检点001-落叶, pt-parking-001: 巡检点001-车位, pt-leaves-002: 巡检点002-落叶
const original = ['pt-window-001', 'pt-window-002', 'pt-leaves-001', 'pt-parking-001', 'pt-leaves-002'];
const move = (points, where) => ({ op: 'move', points, where });
const insert = (points, where) => ({ op: 'insert', points, where });
const remove = (...points) => ({ op: 'remove', points });
const replace = (from, ...to) => ({ op: 'replace', from, to });

test('route editing applies ordered operations and preserves unmentioned stops', () => {
  for (const [operations, expected] of [
    [[move(['巡检点002-窗户', '巡检点001-落叶', '巡检点001-窗户'], 'front')], ['pt-window-002', 'pt-leaves-001', 'pt-window-001', 'pt-parking-001', 'pt-leaves-002']],
    [[move(['巡检点001-落叶', '巡检点002-窗户'], 'front')], ['pt-leaves-001', 'pt-window-002', 'pt-window-001', 'pt-parking-001', 'pt-leaves-002']],
    [[move(['巡检点001-车位'], 'front')], ['pt-parking-001', 'pt-window-001', 'pt-window-002', 'pt-leaves-001', 'pt-leaves-002']],
    [[move(['巡检点001-落叶'], { before: '巡检点001-窗户' })], ['pt-leaves-001', 'pt-window-001', 'pt-window-002', 'pt-parking-001', 'pt-leaves-002']],
    [[move(['巡检点001-窗户'], { after: '巡检点002-落叶' })], ['pt-window-002', 'pt-leaves-001', 'pt-parking-001', 'pt-leaves-002', 'pt-window-001']],
    [[insert(['巡检点004-窗户'], { after: '巡检点001-落叶' })], ['pt-window-001', 'pt-window-002', 'pt-leaves-001', 'pt-window-004', 'pt-parking-001', 'pt-leaves-002']],
    [[insert(['巡检点004-窗户'], 'front')], ['pt-window-004', ...original]],
    [[insert(['巡检点004-窗户'], 'end')], [...original, 'pt-window-004']],
    [[remove('巡检点001-窗户')], ['pt-window-002', 'pt-leaves-001', 'pt-parking-001', 'pt-leaves-002']],
    [[replace('巡检点001-车位', '巡检点004-窗户')], ['pt-window-001', 'pt-window-002', 'pt-leaves-001', 'pt-window-004', 'pt-leaves-002']],
    [[replace('巡检点001-车位', '巡检点004-窗户', '巡检点005-窗户')], ['pt-window-001', 'pt-window-002', 'pt-leaves-001', 'pt-window-004', 'pt-window-005', 'pt-leaves-002']],
    [[remove('巡检点002-落叶'), insert(['巡检点004-窗户'], 'end'), move(['巡检点002-窗户'], 'front')], ['pt-window-002', 'pt-window-001', 'pt-leaves-001', 'pt-parking-001', 'pt-window-004']]
  ]) assert.deepEqual(editRoute(original, operations, catalog).points, expected);
  assert.equal(editRoute(original, [move(['巡检点002-落叶'], 'end')], catalog).unchanged, true);
  assert.deepEqual(editRoute(original, [move(['巡检点001-窗户'], 'front')], catalog, { area: '其他区域' }).points, original);
});

test('invalid route edits fail atomically and expose the failing step', () => {
  for (const [ops, code] of [
    [[move(['巡检点002-窗户'], 'front'), remove('巡检点004-窗户')], 'POINT_NOT_IN_ROUTE'],
    [[remove(...original)], 'EMPTY_SELECTION'],
    [[move(['巡检点002-窗户'], { before: '巡检点002-窗户' })], 'INVALID_ANCHOR'],
    [[insert(['巡检点002-窗户'], 'end')], 'POINT_ALREADY_IN_ROUTE'],
    [[move(['落叶'], 'front')], 'POINT_AMBIGUOUS']
  ]) assert.equal(editRoute(Object.freeze([...original]), ops, catalog).error.code, code);
  assert.match(editRoute(original, [move(['巡检点002-窗户'], 'front'), remove('巡检点004-窗户')], catalog).error.text, /第 2 步.*巡检点004-窗户/);
  assert.deepEqual(editRoute(original, [move(['落叶'], 'front')], catalog).error.candidates.map(p => p.name), ['巡检点001-落叶', '巡检点002-落叶']);
  assert.equal(editRoute(original, [insert(['巡检点004-窗户'], 'front')], catalog, { area: '其他区域' }).error.code, 'POINT_OUT_OF_SCOPE');
  assert.equal(editRoute(original, [move(['巡检点004-窗户'], 'front')], catalog).error.missing, '巡检点004-窗户');
  assert.equal(validRouteEdit([move(['巡检点002-窗户'], { before: '巡检点001-车位', after: '巡检点002-落叶' })]), false);
});

test('consistency rejects omitted stops and contradictory explicit selectors by resolved identity', () => {
  assert.equal(checkEditConsistency(original, [remove('pt-window-001')], ['pt-leaves-001', 'pt-parking-001', 'pt-leaves-002']), false);
  assert.equal(checkEditConsistency(original, [insert(['pt-window-004'], 'end')], original), false);
  assert.equal(checkEditConsistency(original, [move(['pt-window-002'], 'front'), remove('pt-window-002')], ['pt-window-001', 'pt-leaves-001', 'pt-parking-001', 'pt-leaves-002']), false);
  const explicit = { mode: 'explicit', points: ['巡检点001-落叶'] };
  assert.equal(expandRoute({ selectors: [explicit], exclude: ['001枯叶'] }, catalog, 'dog-001').error.code, 'ROUTE_SELF_CONTRADICTION');
  assert.equal(expandRoute({ selectors: [{ mode: 'all' }], exclude: ['巡检点001-落叶'] }, catalog, 'dog-001').points.length, 14);
});

test('edited schedule previews fixed points and runtime skips disabled points without including new points', async () => {
  const route = { selectors: [{ mode: 'all', filters: { area: ['默认区域1'], detection: ['leaves'] } }] };
  const change = planRouteEdit({ route }, { route_edit: [remove('巡检点002-落叶')] }, catalog, 'dog-001');
  const service = scheduleService({}, catalog, true);
  const proposal = await service.propose({ deviceId: 'dog-001', recurrence: {
    cron: '0 8 * * *', timeZone: 'Asia/Shanghai', startsOn: '2099-01-01', endsOn: null
  }, params: change });
  assert.equal(proposal.details.fixedRoute, true);
  assert.equal(proposal.config.params.routeState.origin, 'edited');
  const baseLeaves = catalog.points.find(p => p.point_id === 'pt-leaves-002');
  const point = catalogPoint({ ...baseLeaves, point_id: 'pt-leaves-003', number: 'pt-leaves-003', name: '巡检点003-落叶', aliases: [] });
  const expanded = { ...catalog, points: [...catalog.points, point] };
  assert.deepEqual(scheduledRoute(proposal.config, expanded, 'dog-001').command.points.map(p => p.pointId), ['pt-leaves-001']);
  expanded.points = expanded.points.map(p => p.id === 'pt-leaves-001' ? { ...p, status: 'disabled' } : p);
  assert.match(scheduledRoute(proposal.config, expanded, 'dog-001').text, /没有可用点位/);
  const declared = await service.propose({ deviceId: 'dog-001', recurrence: {
    cron: '0 8 * * *', timeZone: 'Asia/Shanghai', startsOn: '2099-01-01', endsOn: '2099-12-31' }, params: { route } });
  assert.equal(declared.details.dynamicRoute, true);
  assert.equal(declared.details.isDaily, false);
  const daily = await service.propose({ deviceId: 'dog-001', recurrence: proposal.config.timing, params: { route } });
  assert.equal(daily.details.isDaily, true);
  assert.equal(daily.details.dynamicRoute, false);
  assert.ok(daily.details.notices.some(notice => notice.code === 'DAILY_STATIC_ROUTE'));
  assert.deepEqual(scheduledRoute(declared.config, expanded, 'dog-001').command.points.map(p => p.pointId), ['pt-leaves-002', 'pt-leaves-003']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { catalog } from '../backend/catalog.js';
import { expandRoute, migrateRoute, validRoute } from '../agent/route/route-selector.js';

const all = (area, detection) => ({ mode: 'all', filters: {
  ...(area && { area: Array.isArray(area) ? area : [area] }), ...(detection && { detection: [detection] })
} });
const explicit = (...points) => ({ mode: 'explicit', order: 'as_given', points });
const defaultRoute = area => ({ ...all(area), mode: 'default_route' });
const south = all('南区');
const run = (selectors, { exclude, ...options } = {}, points = catalog.points) =>
  expandRoute({ selectors, ...(exclude && { exclude }) }, { ...catalog, points }, 'dog-001', options);

test('selectors combine ordered sets, filters, and exclusions', () => {
  const cases = [
    [[south], ['p6', 'p7']],
    [[all('南区', '火情')], ['p7']],
    [[all(['东区', '南区'])], ['p1', 'p2', 'p5', 'p6', 'p7']],
    [[defaultRoute('东区')], ['p1', 'p2', 'p5']],
    [[all()], catalog.defaultRoute],
    [[all()], ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p8'], { exclude: ['停车区'] }],
    [[explicit('东门', '连廊', '咖啡厅')], ['p2', 'p5', 'p1']],
    [[south, explicit('北楼')], ['p6', 'p7', 'p8']],
    [[explicit('北楼'), south], ['p8', 'p6', 'p7']],
    [[south, explicit('停车区')], ['p6', 'p7']],
    [[defaultRoute('东区'), south], ['p1', 'p2', 'p5', 'p6', 'p7']],
    [[all(['东区', '南区'])], ['p1', 'p2', 'p5', 'p7'], { exclude: ['南门'] }],
    [[all('东区', '火情'), explicit('北楼')], ['p8']],
    [[south], ['p6', 'p7'], { exclude: ['转角咖啡'] }],
    [[south], ['p6', 'p7'], { scopeArea: '南区', exclude: ['转角咖啡'] }],
    [[{ ...explicit('东门'), filters: { area: ['南区'] } }], ['p2'], { warn: false }]
  ];
  for (const [selectors, expected, options] of cases) assert.deepEqual(run(selectors, options).points.map(p => p.pointId), expected);
  assert.deepEqual(run([south, explicit('北楼')]).groups.map(g => [g.summary, g.points]),
    [['南区全部点位', ['p6', 'p7']], ['指定点位', ['p8']]]);
  assert.equal(run([all('东区', '火情'), explicit('北楼')]).notices[0].code, 'PART_EMPTY');
  assert.equal(run([explicit('咖啡厅')]).locations[0].match_by, 'alias');
});

test('scope limits names without changing dynamic selectors, and error text omits internal identifiers', () => {
  const disabled = catalog.points.map(p => p.id === 'p7' ? { ...p, status: 'disabled' } : p);
  const unreachable = catalog.points.map(p => p.id === 'p7' ? { ...p, available_on: ['dog-002'] } : p);
  assert.deepEqual(run([south], {}, disabled).points.map(p => p.pointId), ['p6']);
  for (const [selectors, code, options, points] of [
    [[all('东区', '火情')], 'EMPTY_SELECTION'],
    [[all('东区', '火情'), all('西区', '烟雾')], 'EMPTY_SELECTION'],
    [[south, all('中区')], 'UNKNOWN_FILTER_VALUE'],
    [[explicit('游泳池')], 'POINT_NOT_FOUND'],
    [[explicit('门')], 'POINT_AMBIGUOUS'],
    [[explicit('p7')], 'POINT_DISABLED', {}, disabled],
    [[explicit('停车区')], 'POINT_UNREACHABLE', {}, unreachable],
    [[explicit('咖啡厅')], 'POINT_OUT_OF_SCOPE', { scopeArea: '西区' }],
    [[south, explicit('北楼')], 'POINT_OUT_OF_SCOPE', { scopeArea: '南区' }]
  ]) {
    const { error } = run(selectors, options, points);
    assert.equal(error.code, code);
    assert.doesNotMatch(error.text, /\b(?:p\d+|point_id|selector|mode)\b/i);
  }
  assert.deepEqual(run([explicit('咖啡厅')], { scopeArea: '东区' }).points.map(p => p.pointId), ['p1']);
  assert.deepEqual(run([defaultRoute()], { scopeArea: '南区' }).points.map(p => p.pointId), catalog.defaultRoute);
  assert.equal(run([all('东区')], { scopeArea: '南区' }).notices[0].code, 'SCOPE_MISMATCH');
});

test('validates schema and reads legacy routes without guessing missing points', () => {
  for (const selectors of [[], Array(11).fill(south), [{ mode: 'explicit' }], [{ ...south, points: ['南门'] }]]) {
    assert.equal(validRoute({ selectors }), false);
  }
  assert.deepEqual(migrateRoute({ route: 'default', area: '南区' }).route, { selectors: [defaultRoute('南区')] });
  assert.deepEqual(migrateRoute({ route: { selector: south } }).route.selectors, [south]);
  assert.equal(migrateRoute({ route: 'custom' }).invalidRoute, true);
  assert.equal(migrateRoute({ route: 'custom', area: '南区', points: [{ point: 'p1', pointId: 'p1' }] }).invalidRoute, true);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { catalog } from '../backend/catalog.js';
import { expandRoute, migrateRoute, validRoute } from '../agent/route/route-selector.js';

const all = (area, detection) => ({ mode: 'all', filters: {
  ...(area && { area: Array.isArray(area) ? area : [area] }), ...(detection && { detection: [detection] })
} });
const explicit = (...points) => ({ mode: 'explicit', order: 'as_given', points });
const defaultRoute = (area, route_id = 'default_1') => ({ ...all(area), mode: 'default_route', ...(route_id && { route_id }) });
const fountain = all('喷泉');
const run = (selectors, { exclude, ...options } = {}, points = catalog.points) =>
  expandRoute({ selectors, ...(exclude && { exclude }) }, { ...catalog, points }, 'dog-001', options);

test('selectors combine ordered sets, filters, and exclusions', () => {
  const cases = [
    [[fountain], ['2-3', '3-3']],
    [[all('106号楼', '开关窗')], ['1-2', '2-2', '3-2']],
    [[all(['篮球场', '喷泉'])], ['1-3', '2-3', '3-3']],
    [[defaultRoute('105号楼', 'default_1')], ['1-1', '2-1', '3-1', '4-1', '5-1', '6-1']],
    [[defaultRoute(undefined, 'default_2')], ['1-2', '2-2', '3-2', '4-1', '5-1', '6-1']],
    [[all()], catalog.points.map(p => p.point_id)],
    [[all('106号楼')], ['1-2', '3-2'], { exclude: ['106号楼北侧中'] }],
    [[explicit('东门', '国旗杆', '咖啡厅')], ['4-3', '3-3', '1-3']],
    [[fountain, explicit('北门')], ['2-3', '3-3', '5-3']],
    [[explicit('北门'), fountain], ['5-3', '2-3', '3-3']],
    [[fountain, explicit('国旗杆')], ['2-3', '3-3']],
    [[defaultRoute('106号楼', 'default_2'), fountain], ['1-2', '2-2', '3-2', '2-3', '3-3']],
    [[all(['篮球场', '喷泉'])], ['1-3', '2-3'], { exclude: ['国旗杆'] }],
    [[all('东门', '开关窗'), explicit('北门')], ['5-3']],
    [[fountain], ['2-3', '3-3'], { exclude: ['咖啡厅'] }],
    [[fountain], ['2-3', '3-3'], { scopeArea: '喷泉', exclude: ['咖啡厅'] }],
    [[{ ...explicit('东门'), filters: { area: ['喷泉'] } }], ['4-3'], { warn: false }]
  ];
  for (const [selectors, expected, options] of cases) assert.deepEqual(run(selectors, options).points.map(p => p.pointId), expected);
  assert.deepEqual(run([fountain, explicit('北门')]).groups.map(g => [g.summary, g.points]),
    [['喷泉全部点位', ['2-3', '3-3']], ['指定点位', ['5-3']]]);
  assert.equal(run([all('东门', '开关窗'), explicit('北门')]).notices[0].code, 'PART_EMPTY');
  assert.equal(run([explicit('咖啡店')]).locations[0].match_by, 'alias');
});

test('scope limits names without changing dynamic selectors, and error text omits internal identifiers', () => {
  const disabled = catalog.points.map(p => p.id === '3-3' ? { ...p, status: 'disabled' } : p);
  const unreachable = catalog.points.map(p => p.id === '3-3' ? { ...p, available_on: ['dog-002'] } : p);
  assert.deepEqual(run([fountain], {}, disabled).points.map(p => p.pointId), ['2-3']);
  for (const [selectors, code, options, points] of [
    [[all('东门', '开关窗')], 'EMPTY_SELECTION'],
    [[all('东门', '开关窗'), all('北门', '开关窗')], 'EMPTY_SELECTION'],
    [[fountain, all('中区')], 'UNKNOWN_FILTER_VALUE'],
    [[{ mode: 'default_route' }], 'DEFAULT_ROUTE_AMBIGUOUS'],
    [[explicit('游泳池')], 'POINT_NOT_FOUND'],
    [[explicit('门')], 'POINT_AMBIGUOUS'],
    [[explicit('3-3')], 'POINT_DISABLED', {}, disabled],
    [[explicit('国旗杆')], 'POINT_UNREACHABLE', {}, unreachable],
    [[explicit('咖啡厅')], 'POINT_OUT_OF_SCOPE', { scopeArea: '106号楼' }],
    [[fountain, explicit('北门')], 'POINT_OUT_OF_SCOPE', { scopeArea: '喷泉' }]
  ]) {
    const { error } = run(selectors, options, points);
    assert.equal(error.code, code);
    assert.doesNotMatch(error.text, /\b(?:p\d+|point_id|selector|mode)\b/i);
  }
  assert.deepEqual(run([explicit('咖啡厅')], { scopeArea: '篮球场' }).points.map(p => p.pointId), ['1-3']);
  assert.deepEqual(run([defaultRoute(undefined, 'default_1')], { scopeArea: '喷泉' }).points.map(p => p.pointId), catalog.defaultRoutes[0].points);
  assert.equal(run([all('105号楼')], { scopeArea: '喷泉' }).notices[0].code, 'SCOPE_MISMATCH');
});

test('validates schema and reads legacy routes without guessing missing points', () => {
  for (const selectors of [[], Array(11).fill(fountain), [{ mode: 'explicit' }], [{ ...fountain, points: ['北门'] }]]) {
    assert.equal(validRoute({ selectors }), false);
  }
  assert.deepEqual(migrateRoute({ route: 'default', area: '105号楼' }).route, { selectors: [{ mode: 'default_route', filters: { area: ['105号楼'] } }] });
  assert.deepEqual(migrateRoute({ route: { selector: fountain } }).route.selectors, [fountain]);
  assert.equal(migrateRoute({ route: 'custom' }).invalidRoute, true);
  assert.equal(migrateRoute({ route: 'custom', area: '105号楼', points: [{ point: '1-1', pointId: '1-1' }] }).invalidRoute, true);
});

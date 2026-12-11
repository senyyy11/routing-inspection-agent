import test from 'node:test';
import assert from 'node:assert/strict';
import { catalog, catalogPoint } from '../backend/catalog.js';
import { expandRoute, migrateRoute, validRoute } from '../agent/route/route-selector.js';

const all = (area, detection) => ({ mode: 'all', filters: {
  ...(area && { area: Array.isArray(area) ? area : [area] }), ...(detection && { detection: [detection] })
} });
const explicit = (...points) => ({ mode: 'explicit', order: 'as_given', points });
const defaultRoute = (area, route_id = 'default_1') => ({ ...all(area), mode: 'default_route', ...(route_id && { route_id }) });
const run = (selectors, { exclude, ...options } = {}, customCatalog = catalog) =>
  expandRoute({ selectors, ...(exclude && { exclude }) }, customCatalog, 'dog-001', options);

function makeMultiRegionCatalog() {
  const mk = (id, name, aliases, regions, capabilities = []) => catalogPoint({
    point_id: id,
    number: id,
    name,
    aliases: [name, ...aliases],
    regions,
    region: regions.join('、'),
    type: '测试点',
    coords: { lng: 117.223, lat: 39.085 },
    description: name,
    capabilities,
    detection: capabilities[0] ?? '',
    available_on: [],
    status: 'enabled'
  });
  const points = [
    mk('a-1', 'A区1号窗', ['A1'], ['A区'], ['window']),
    mk('a-2', 'A区2号窗', ['A2'], ['A区'], ['window']),
    mk('b-1', 'B区1号叶', ['B1', 'B区枯叶'], ['B区'], ['leaves']),
    mk('b-2', 'B区2号叶', ['B2'], ['B区'], ['leaves']),
    mk('c-1', 'C区东门', ['C东'], ['C区'], []),
    mk('c-2', 'C区北门', ['C北'], ['C区'], [])
  ];
  return {
    ...catalog,
    points,
    defaultRoutes: [
      { id: 'default_1', name: '默认路线1', aliases: ['默认路线1'], points: ['a-1', 'a-2', 'b-1'] },
      { id: 'default_2', name: '默认路线2', aliases: ['默认路线2'], points: ['b-1', 'b-2', 'c-1'] }
    ],
    defaultRoute: ['a-1', 'a-2', 'b-1']
  };
}

test('selectors combine ordered sets, filters, and exclusions', () => {
  // Default catalog tests
  const defaultCases = [
    [[all('默认区域1', '窗户检测')], ['pt-window-001', 'pt-window-002', 'pt-window-003', 'pt-window-004', 'pt-window-005', 'pt-window-006']],
    [[all('默认区域1', '落叶检测')], ['pt-leaves-001', 'pt-leaves-002']],
    [[all('默认区域1', '车位检测')], ['pt-parking-001', 'pt-parking-002', 'pt-parking-003']],
    [[defaultRoute(undefined, 'default_1')], catalog.defaultRoutes[0].points],
    [[{ mode: 'default_route' }], catalog.defaultRoutes[0].points],
    [[all()], catalog.points.map(p => p.point_id)],
    [[all('默认区域1', '车位检测')], ['pt-parking-001', 'pt-parking-003'], { exclude: ['巡检点002-车位'] }],
    [[explicit('001起点', '巡检点001-落叶', '巡检点001-车位')], ['wp-001', 'pt-leaves-001', 'pt-parking-001']],
    [[all('默认区域1', '落叶检测'), explicit('001起点')], ['pt-leaves-001', 'pt-leaves-002', 'wp-001']],
    [[explicit('001起点'), all('默认区域1', '落叶检测')], ['wp-001', 'pt-leaves-001', 'pt-leaves-002']],
    [[all('默认区域1', '落叶检测'), explicit('巡检点001-落叶')], ['pt-leaves-001', 'pt-leaves-002']]
  ];
  for (const [selectors, expected, options] of defaultCases) {
    assert.deepEqual(run(selectors, options).points.map(p => p.pointId), expected);
  }
  assert.equal(run([explicit('001枯叶')]).locations[0].match_by, 'alias');
  assert.equal(run([explicit('001枯叶')]).points[0].pointId, 'pt-leaves-001');

  // Multi-region & multi-default-route generic mechanism tests
  const multi = makeMultiRegionCatalog();
  const areaB = all('B区');
  const multiCases = [
    [[areaB], ['b-1', 'b-2']],
    [[all('A区', '窗户检测')], ['a-1', 'a-2']],
    [[all(['A区', 'B区'])], ['a-1', 'a-2', 'b-1', 'b-2']],
    [[defaultRoute('A区', 'default_1')], ['a-1', 'a-2']],
    [[defaultRoute(undefined, 'default_2')], ['b-1', 'b-2', 'c-1']],
    [[defaultRoute('B区', 'default_2'), all('C区')], ['b-1', 'b-2', 'c-1', 'c-2']],
    [[all(['A区', 'B区'])], ['a-1', 'a-2', 'b-1'], { exclude: ['B区2号叶'] }],
    [[all('C区', '窗户检测'), explicit('C区北门')], ['c-2']],
    [[areaB], ['b-1', 'b-2'], { exclude: ['A区1号窗'] }],
    [[areaB], ['b-1', 'b-2'], { scopeArea: 'B区', exclude: ['A区1号窗'] }],
    [[{ ...explicit('C区东门'), filters: { area: ['B区'] } }], ['c-1'], { warn: false }]
  ];
  for (const [selectors, expected, options] of multiCases) {
    assert.deepEqual(run(selectors, options, multi).points.map(p => p.pointId), expected);
  }
  assert.deepEqual(run([areaB, explicit('C区北门')], {}, multi).groups.map(g => [g.summary, g.points]),
    [['B区全部点位', ['b-1', 'b-2']], ['指定点位', ['c-2']]]);
  assert.equal(run([all('C区', '窗户检测'), explicit('C区北门')], {}, multi).notices[0].code, 'PART_EMPTY');
});

test('scope limits names without changing dynamic selectors, and error text omits internal identifiers', () => {
  const disabled = { ...catalog, points: catalog.points.map(p => p.id === 'pt-leaves-002' ? { ...p, status: 'disabled' } : p) };
  const unreachable = { ...catalog, points: catalog.points.map(p => p.id === 'pt-leaves-002' ? { ...p, available_on: ['dog-002'] } : p) };
  assert.deepEqual(run([all('默认区域1', '落叶检测')], {}, disabled).points.map(p => p.pointId), ['pt-leaves-001']);

  const multi = makeMultiRegionCatalog();
  const areaB = all('B区');
  for (const [selectors, code, options, customCatalog] of [
    [[all('C区', '窗户检测')], 'EMPTY_SELECTION', {}, multi],
    [[all('C区', '窗户检测'), all('B区', '窗户检测')], 'EMPTY_SELECTION', {}, multi],
    [[all('默认区域1'), all('中区')], 'UNKNOWN_FILTER_VALUE', {}, catalog],
    [[{ mode: 'default_route' }], 'DEFAULT_ROUTE_AMBIGUOUS', {}, multi],
    [[explicit('游泳池')], 'POINT_NOT_FOUND', {}, catalog],
    [[explicit('窗户')], 'POINT_AMBIGUOUS', {}, catalog],
    [[explicit('pt-leaves-002')], 'POINT_DISABLED', {}, disabled],
    [[explicit('巡检点002-落叶')], 'POINT_UNREACHABLE', {}, unreachable],
    [[explicit('A区1号窗')], 'POINT_OUT_OF_SCOPE', { scopeArea: 'B区' }, multi],
    [[areaB, explicit('C区北门')], 'POINT_OUT_OF_SCOPE', { scopeArea: 'B区' }, multi]
  ]) {
    const { error } = run(selectors, options, customCatalog);
    assert.equal(error.code, code);
    assert.doesNotMatch(error.text, /\b(?:p\d+|point_id|selector|mode)\b/i);
  }
  assert.deepEqual(run([explicit('A区1号窗')], { scopeArea: 'A区' }, multi).points.map(p => p.pointId), ['a-1']);
  assert.deepEqual(run([defaultRoute(undefined, 'default_1')], { scopeArea: 'B区' }, multi).points.map(p => p.pointId), multi.defaultRoutes[0].points);
  assert.equal(run([all('A区')], { scopeArea: 'B区' }, multi).notices[0].code, 'SCOPE_MISMATCH');
});

test('validates schema and reads legacy routes without guessing missing points', () => {
  const area = all('默认区域1');
  for (const selectors of [[], Array(11).fill(area), [{ mode: 'explicit' }], [{ ...area, points: ['001起点'] }]]) {
    assert.equal(validRoute({ selectors }), false);
  }
  assert.deepEqual(migrateRoute({ route: 'default', area: '默认区域1' }).route, { selectors: [{ mode: 'default_route', filters: { area: ['默认区域1'] } }] });
  assert.deepEqual(migrateRoute({ route: { selector: area } }).route.selectors, [area]);
  assert.equal(migrateRoute({ route: 'custom' }).invalidRoute, true);
  assert.equal(migrateRoute({ route: 'custom', area: '默认区域1', points: [{ point: 'pt-window-001', pointId: 'pt-window-001' }] }).invalidRoute, true);
});

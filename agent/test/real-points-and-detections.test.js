import assert from 'node:assert/strict';
import test from 'node:test';
import {
  catalog,
  capabilitiesOf,
  defaultRoutes,
  detectionCatalog,
  detections,
  pointSeeds,
  regionsOf,
  runtimeCatalog
} from '../backend/catalog.js';
import { migratePoints, readPointCatalog } from '../backend/store/point-store.js';
import { expandRoute } from '../agent/route/route-selector.js';
import { changedLocation } from '../agent/semantic/location-resolver.js';
import { handle, prepareInspection } from '../agent/draft/workflow.js';
import { buildVoiceHotwordPrompt, correctVoiceTranscript } from '../agent/semantic/voice-terminology.js';

const newSession = (deviceId = 'dog-001') => ({
  id: crypto.randomUUID(),
  deviceId,
  phase: 'draft',
  draft: {},
  draftVersion: 0
});

test('1. multi-region expansion deduplicates shared points in order (篮球场 + 喷泉 -> 1-3 -> 2-3 -> 3-3)', () => {
  const p23 = catalog.points.find(p => p.id === '2-3');
  assert.equal(p23.name, '篮球场过道');
  assert.equal(p23.description, '篮球场与喷泉连接过道');
  assert.deepEqual(regionsOf(p23), ['喷泉', '篮球场']);

  const expanded = expandRoute(
    { selectors: [{ mode: 'all', filters: { area: ['篮球场', '喷泉'] } }] },
    catalog,
    'dog-001'
  );
  assert.equal(expanded.error, undefined);
  assert.deepEqual(expanded.points.map(p => p.pointId), ['1-3', '2-3', '3-3']);
  assert.deepEqual(expanded.locations.map(p => p.name), ['咖啡厅', '篮球场过道', '国旗杆']);
});

test('2. two default routes expand when specified and prompt disambiguation when omitted', async () => {
  const r1 = expandRoute({ selectors: [{ mode: 'default_route', route_id: 'default_1' }] }, catalog, 'dog-001');
  assert.equal(r1.error, undefined);
  assert.deepEqual(r1.points.map(p => p.pointId), ['1-1', '2-1', '3-1', '4-1', '5-1', '6-1']);

  const r2 = expandRoute({ selectors: [{ mode: 'default_route', route_name: '默认路线2' }] }, catalog, 'dog-001');
  assert.equal(r2.error, undefined);
  assert.deepEqual(r2.points.map(p => p.pointId), ['1-2', '2-2', '3-2', '4-1', '5-1', '6-1']);

  const session = newSession();
  const ambiguous = await handle(session, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'default_route' }] }
  }, {}, catalog);
  assert.equal(ambiguous.errorCode, 'DEFAULT_ROUTE_AMBIGUOUS');
  assert.equal(ambiguous.proposal, undefined);
  assert.equal(ambiguous.slotOptions.length, 2);
  assert.match(ambiguous.slotOptions[0].label, /默认路线1/);
  assert.match(ambiguous.slotOptions[1].label, /默认路线2/);
});

test('3. missing task_detections prompts dynamically with 4 options for window-capable routes and 2 for non-window routes', async () => {
  const sWindow = newSession();
  const askWindow = await handle(sWindow, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'all', filters: { area: ['105号楼'] } }] }
  }, {}, catalog);
  assert.equal(askWindow.proposal, undefined);
  assert.deepEqual(sWindow.taskDraft.missing, ['task_detections']);
  assert.equal(askWindow.slotOptions.length, 4);
  assert.ok(askWindow.slotOptions.some(o => o.label.includes('开关窗')));
  assert.ok(askWindow.slotOptions.some(o => o.label.includes('落叶')));
  assert.ok(askWindow.slotOptions.some(o => o.label.includes('常规')));

  const sNoWindow = newSession();
  const askNoWindow = await handle(sNoWindow, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'explicit', points: ['东门'] }] }
  }, {}, catalog);
  assert.equal(askNoWindow.proposal, undefined);
  assert.deepEqual(sNoWindow.taskDraft.missing, ['task_detections']);
  assert.equal(askNoWindow.slotOptions.length, 2);
  assert.ok(!askNoWindow.slotOptions.some(o => o.label.includes('开关窗')));
  assert.ok(askNoWindow.slotOptions.some(o => o.label.includes('落叶')));
  assert.ok(askNoWindow.slotOptions.some(o => o.label.includes('常规')));
});

test('4. point-level window detection validates capabilities and emits detections arrays cleanly', () => {
  const ok = prepareInspection({
    route: { selectors: [{ mode: 'all', filters: { area: ['106号楼'] } }] },
    detections: ['window'],
    timing: 'immediate'
  }, catalog, 'dog-001');
  assert.equal(ok.routeError, undefined);
  assert.deepEqual(ok.command.points, [
    { pointId: '1-2', detections: ['window'] },
    { pointId: '2-2', detections: ['window'] },
    { pointId: '3-2', detections: ['window'] }
  ]);
  assert.deepEqual(ok.command.global_detections, []);

  const bad = prepareInspection({
    route: { selectors: [{ mode: 'explicit', points: ['咖啡厅'] }] },
    detections: ['window'],
    timing: 'immediate'
  }, catalog, 'dog-001');
  assert.equal(bad.routeError?.code, 'POINT_DETECTION');
  assert.match(bad.text, /咖啡厅.*不支持开关窗/);

  const mixed = prepareInspection({
    route: {
      selectors: [{
        mode: 'explicit',
        order: 'as_given',
        points: [{ point: '105号楼南侧西', detection: 'window' }, { point: '东门' }]
      }]
    },
    timing: 'immediate'
  }, catalog, 'dog-001');
  assert.equal(mixed.routeError, undefined);
  assert.deepEqual(mixed.command.points, [
    { pointId: '1-1', detections: ['window'] },
    { pointId: '4-3', detections: [] }
  ]);
  assert.deepEqual(mixed.command.global_detections, []);
});

test('5. global leaves detection goes to global_detections only and adds scope notice when requested on a single point', () => {
  const areaLeaves = prepareInspection({
    route: { selectors: [{ mode: 'all', filters: { area: ['篮球场', '喷泉'] } }] },
    detections: ['leaves'],
    timing: 'immediate'
  }, catalog, 'dog-001');
  assert.equal(areaLeaves.routeError, undefined);
  assert.deepEqual(areaLeaves.command.global_detections, ['leaves']);
  assert.deepEqual(areaLeaves.command.points, [
    { pointId: '1-3', detections: [] },
    { pointId: '2-3', detections: [] },
    { pointId: '3-3', detections: [] }
  ]);

  const singlePointLeaves = prepareInspection({
    route: { selectors: [{ mode: 'explicit', points: [{ point: '咖啡厅', detection: 'leaves' }] }] },
    timing: 'immediate'
  }, catalog, 'dog-001');
  assert.equal(singlePointLeaves.routeError, undefined);
  assert.deepEqual(singlePointLeaves.command.global_detections, ['leaves']);
  assert.deepEqual(singlePointLeaves.command.points, [{ pointId: '1-3', detections: [] }]);
  assert.ok(singlePointLeaves.notices?.some(n => n.code === 'GLOBAL_DETECTION_SCOPE'));
});

test('6. always-on fire detection is never dispatched and disable_fire is rejected', async () => {
  const preparedFire = prepareInspection({
    route: { selectors: [{ mode: 'explicit', points: ['东门'] }] },
    detections: ['fire'],
    timing: 'immediate'
  }, catalog, 'dog-001');
  assert.equal(preparedFire.routeError, undefined);
  assert.deepEqual(preparedFire.command.points, [{ pointId: '4-3', detections: [] }]);
  assert.deepEqual(preparedFire.command.global_detections, []);
  assert.ok(preparedFire.notices?.some(n => n.code === 'FIRE_ALWAYS_ON'));

  const session = newSession();
  const fireTask = await handle(session, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'explicit', points: ['东门'] }] },
    detections: ['fire'],
    timing: 'immediate'
  }, {}, catalog);
  assert.equal(fireTask.errorCode, undefined);
  assert.ok(fireTask.proposal);
  assert.deepEqual(fireTask.proposal.details.global_detections, []);
  assert.ok(fireTask.proposal.details.globalDetectionLabels.some(label => label.includes('火情')));

  const disableSession = newSession();
  const blocked = await handle(disableSession, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'explicit', points: ['东门'] }] },
    disable_fire: true
  }, {}, catalog);
  assert.equal(blocked.errorCode, 'FIRE_CANNOT_DISABLE');
  assert.equal(blocked.proposal, undefined);
  assert.match(blocked.text, /火情.*默认.*无法关闭/);
});

test('7. reserved illegal_parking is excluded from enabled detections and intercepted on request', async () => {
  assert.equal(detectionCatalog.illegal_parking.enabled, false);
  assert.equal(detectionCatalog.illegal_parking.scope, 'global');
  assert.equal(Object.hasOwn(detections, 'illegal_parking'), false);
  assert.equal(Object.hasOwn(detections, 'crowd'), false);
  assert.equal(Object.hasOwn(detections, 'smoke'), false);

  const session = newSession();
  const blocked = await handle(session, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'explicit', points: ['东门'] }] },
    detections: ['illegal_parking']
  }, {}, catalog);
  assert.equal(blocked.errorCode, 'UNSUPPORTED_DETECTION');
  assert.equal(blocked.proposal, undefined);
  assert.match(blocked.text, /车辆违停.*暂不支持/);
});

test('8. optional coordinates work without lat/lng and validate cleanly when present', () => {
  const noCoords = prepareInspection({
    route: { selectors: [{ mode: 'explicit', points: ['105号楼南侧西'] }] },
    detections: ['window'],
    timing: 'immediate'
  }, catalog, 'dog-001');
  assert.equal(noCoords.routeError, undefined);
  assert.equal('lat' in noCoords.command.points[0], false);
  assert.equal('lng' in noCoords.command.points[0], false);
  assert.equal(changedLocation(noCoords.command.points, catalog.points, 'dog-001'), undefined);

  const withCoordsCatalog = structuredClone(catalog);
  const p = withCoordsCatalog.points.find(item => item.id === '1-1');
  p.coords = { lat: 39.105, lng: 117.105 };
  p.lat = 39.105;
  p.lng = 117.105;
  const withCoords = prepareInspection({
    route: { selectors: [{ mode: 'explicit', points: ['105号楼南侧西'] }] },
    detections: ['window'],
    timing: 'immediate'
  }, withCoordsCatalog, 'dog-001');
  assert.equal(withCoords.routeError, undefined);
  assert.equal(withCoords.command.points[0].lat, 39.105);
  assert.equal(withCoords.command.points[0].lng, 117.105);
  assert.equal(changedLocation(withCoords.command.points, withCoordsCatalog.points, 'dog-001'), undefined);
});

test('9. live/demo catalogs stay in sync and migratePoints replaces legacy p1~p8 with 14 real points', async () => {
  const live = runtimeCatalog({ GATEWAY_DEVICES: JSON.stringify([{ id: 'dog-001', name: '现场一号狗' }]) });
  assert.equal(live.environment, 'live');
  assert.equal(live.points.length, 14);
  assert.equal(live.defaultRoutes.length, 2);
  assert.deepEqual(live.defaultRoute, defaultRoutes[0].points);
  assert.deepEqual(live.detections, detections);
  assert.deepEqual(capabilitiesOf({ detection: 'window' }), ['window']);
  assert.deepEqual(capabilitiesOf({ detection: 'leaves' }), []);

  // Mock DB with legacy p1~p8 rows
  const rows = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'].map(id => ({
    point_id: id, number: id, name: id, aliases: [], region: '东区', regions: [],
    type: '楼宇', coords: { lat: 39.1, lng: 117.1 }, description: id, available_on: [],
    status: 'enabled', detection: 'window', capabilities: [], sort_order: 1
  }));
  const mockDb = {
    async query(sql, params = []) {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.startsWith('CREATE TABLE') || q.startsWith('ALTER TABLE')) return { rows: [] };
      if (q.startsWith('SELECT COUNT(*)::int AS total')) {
        const legacyIds = params[0];
        return {
          rows: [{
            total: rows.length,
            has_legacy: rows.some(r => legacyIds.includes(r.point_id)),
            has_real: rows.some(r => r.point_id === '1-1')
          }]
        };
      }
      if (q.startsWith('DELETE FROM inspection_points')) {
        const legacyIds = params[0];
        for (let i = rows.length - 1; i >= 0; i--) {
          if (legacyIds.includes(rows[i].point_id)) rows.splice(i, 1);
        }
        return { rows: [] };
      }
      if (q.startsWith('INSERT INTO inspection_points')) {
        const inserted = JSON.parse(params[0]);
        for (const item of inserted) {
          if (!rows.some(r => r.point_id === item.point_id)) rows.push(item);
        }
        return { rows: [] };
      }
      if (q.startsWith('UPDATE inspection_points SET regions')) {
        for (const r of rows) {
          if (!r.regions?.length && r.region) r.regions = [r.region];
        }
        return { rows: [] };
      }
      if (q.startsWith('UPDATE inspection_points SET capabilities')) {
        const allowed = params[0];
        for (const r of rows) {
          if (!r.capabilities?.length && allowed.includes(r.detection)) r.capabilities = [r.detection];
        }
        return { rows: [] };
      }
      if (q.startsWith('SELECT * FROM inspection_points')) {
        return { rows: [...rows].sort((a, b) => (a.sort_order ?? 999) - (b.sort_order ?? 999)) };
      }
      throw new Error(`Unexpected SQL: ${q}`);
    }
  };

  await migratePoints(mockDb, false);
  assert.equal(rows.length, pointSeeds.length);
  assert.ok(!rows.some(r => r.point_id.startsWith('p')));
  assert.ok(rows.some(r => r.point_id === '1-1'));

  const loaded = await readPointCatalog(mockDb, live);
  assert.equal(loaded.points.length, 14);
  assert.equal(loaded.defaultRoutes.length, 2);
  assert.deepEqual(loaded.defaultRoute, ['1-1', '2-1', '3-1', '4-1', '5-1', '6-1']);
});

test('10. voice hotwords and homophone correction cover real points, regions, routes, and detections', () => {
  const prompt = buildVoiceHotwordPrompt(catalog);
  for (const term of ['105号楼', '106号楼', '篮球场过道', '国旗杆', '咖啡厅', '默认路线1', '默认路线2', '开关窗', '落叶', '火情', '车辆违停']) {
    assert.ok(prompt.includes(term), `Hotword prompt should include ${term}`);
  }

  assert.equal(correctVoiceTranscript('去105好楼南侧西查开关窗', catalog).text, '去105号楼南侧西查开关窗');
  assert.equal(correctVoiceTranscript('去幺零五号楼南侧西查开关窗', catalog).text, '去105号楼南侧西查开关窗');
  assert.equal(correctVoiceTranscript('去幺〇五号楼查开关窗', catalog).text, '去105号楼查开关窗');
  assert.equal(correctVoiceTranscript('去幺零六号楼北侧东查开关窗', catalog).text, '去106号楼北侧东查开关窗');
  assert.equal(correctVoiceTranscript('去兰球场过道看落叶', catalog).text, '去篮球场过道看落叶');
  assert.equal(correctVoiceTranscript('去国奇杆巡检', catalog).text, '去国旗杆巡检');
  assert.equal(correctVoiceTranscript('查一下车亮违停', catalog).text, '查一下车辆违停');
});

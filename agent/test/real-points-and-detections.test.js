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
import { encodeRequest } from '../backend/protocol/adapter.js';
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

const EXPECTED_DEFAULT_ROUTE_IDS = [
  'pt-window-001',
  'pt-window-002',
  'pt-window-003',
  'pt-leaves-001',
  'pt-leaves-002',
  'pt-window-004',
  'pt-window-005',
  'pt-window-006',
  'pt-parking-001',
  'pt-parking-002',
  'pt-parking-003'
];

test('1. catalog defines 15 points in 默认区域1 with lng/lat coords, 3 point capabilities, fire always-on, and 11-point default_1 route', () => {
  assert.equal(pointSeeds.length, 15);
  assert.equal(catalog.points.length, 15);

  for (const pt of catalog.points) {
    assert.deepEqual(regionsOf(pt), ['默认区域1']);
    assert.equal(Number.isFinite(pt.coords?.lng), true, `${pt.id} missing coords.lng`);
    assert.equal(Number.isFinite(pt.coords?.lat), true, `${pt.id} missing coords.lat`);
    assert.equal(pt.lng, pt.coords.lng);
    assert.equal(pt.lat, pt.coords.lat);
  }

  const waypoints = ['wp-001', 'wp-002', 'wp-003', 'wp-004'];
  const windowPoints = ['pt-window-001', 'pt-window-002', 'pt-window-003', 'pt-window-004', 'pt-window-005', 'pt-window-006'];
  const leavesPoints = ['pt-leaves-001', 'pt-leaves-002'];
  const parkingPoints = ['pt-parking-001', 'pt-parking-002', 'pt-parking-003'];

  for (const id of waypoints) assert.deepEqual(capabilitiesOf(catalog.points.find(p => p.id === id)), []);
  for (const id of windowPoints) assert.deepEqual(capabilitiesOf(catalog.points.find(p => p.id === id)), ['window']);
  for (const id of leavesPoints) assert.deepEqual(capabilitiesOf(catalog.points.find(p => p.id === id)), ['leaves']);
  for (const id of parkingPoints) assert.deepEqual(capabilitiesOf(catalog.points.find(p => p.id === id)), ['parking']);

  assert.equal(detectionCatalog.window.scope, 'point');
  assert.equal(detectionCatalog.leaves.scope, 'point');
  assert.equal(detectionCatalog.parking.scope, 'point');
  assert.equal(detectionCatalog.fire.scope, 'always_on');
  assert.equal(detectionCatalog.fire.defaultOn, true);
  assert.deepEqual(Object.keys(detections).sort(), ['fire', 'leaves', 'parking', 'window']);

  assert.equal(defaultRoutes.length, 1);
  assert.equal(defaultRoutes[0].id, 'default_1');
  assert.deepEqual(defaultRoutes[0].points, EXPECTED_DEFAULT_ROUTE_IDS);
  assert.deepEqual(catalog.defaultRoute, EXPECTED_DEFAULT_ROUTE_IDS);
  for (const wp of waypoints) {
    assert.equal(defaultRoutes[0].points.includes(wp), false);
  }
});

test('2. default_1 route without specified detections auto-runs all 11 points by capability and serializes wire format cleanly', async () => {
  const expanded = expandRoute({ selectors: [{ mode: 'default_route' }] }, catalog, 'dog-001');
  assert.equal(expanded.error, undefined);
  assert.deepEqual(expanded.points.map(p => p.pointId), EXPECTED_DEFAULT_ROUTE_IDS);

  const session = newSession();
  const reply = await handle(session, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'default_route' }] },
    timing: 'immediate'
  }, {}, catalog);

  assert.equal(reply.errorCode, undefined);
  assert.ok(reply.proposal, 'default_1 without detections should directly produce a submit proposal');
  const prepared = prepareInspection(reply.proposal.draft, catalog, 'dog-001');
  assert.equal(prepared.routeError, undefined);
  assert.equal(prepared.command.points.length, 11);
  assert.deepEqual(prepared.command.global_detections, []);

  const byId = new Map(catalog.points.map(p => [p.id, p]));
  for (const pt of prepared.command.points) {
    const expectedCap = byId.get(pt.pointId).capabilities;
    assert.deepEqual(pt.detections, expectedCap);
    assert.equal(pt.lng, byId.get(pt.pointId).lng);
    assert.equal(pt.lat, byId.get(pt.pointId).lat);
  }

  // Verify MQTT create wire format: point: [lng, lat], detections: string, global_detections: "", no lat/lng/pointId
  const encoded = encodeRequest('create', prepared.command, { requestId: 'req-default-all', now: 1_893_456_000_000 });
  assert.equal(encoded.payload.global_detections, '');
  assert.equal(encoded.payload.points.length, 11);
  encoded.payload.points.forEach((wirePt, index) => {
    const src = byId.get(EXPECTED_DEFAULT_ROUTE_IDS[index]);
    assert.deepEqual(wirePt, {
      point: [src.coords.lng, src.coords.lat],
      detections: src.capabilities[0]
    });
    assert.equal('lat' in wirePt, false);
    assert.equal('lng' in wirePt, false);
    assert.equal('pointId' in wirePt, false);
  });
});

test('3. default_1 route with window-only detection sets window on 6 window points and "" on the other 5 in wire format', () => {
  const prepared = prepareInspection({
    route: { selectors: [{ mode: 'default_route' }] },
    detections: ['window'],
    timing: 'immediate'
  }, catalog, 'dog-001');

  assert.equal(prepared.routeError, undefined);
  assert.equal(prepared.command.points.length, 11);
  assert.deepEqual(prepared.command.global_detections, []);
  assert.ok(prepared.notices?.some(n => n.code === 'POINT_CAPABILITY_SCOPED'));

  const windowCount = prepared.command.points.filter(p => p.detections.includes('window')).length;
  const emptyCount = prepared.command.points.filter(p => p.detections.length === 0).length;
  assert.equal(windowCount, 6);
  assert.equal(emptyCount, 5);

  const byId = new Map(catalog.points.map(p => [p.id, p]));
  for (const pt of prepared.command.points) {
    const isWindow = pt.pointId.startsWith('pt-window-');
    assert.deepEqual(pt.detections, isWindow ? ['window'] : []);
  }

  const encoded = encodeRequest('create', prepared.command, { requestId: 'req-default-win', now: 1_893_456_000_000 });
  assert.equal(encoded.payload.global_detections, '');
  encoded.payload.points.forEach((wirePt, index) => {
    const id = EXPECTED_DEFAULT_ROUTE_IDS[index];
    const src = byId.get(id);
    assert.deepEqual(wirePt, {
      point: [src.coords.lng, src.coords.lat],
      detections: id.startsWith('pt-window-') ? 'window' : ''
    });
  });
});

test('4. point-level capability validation, mixed explicit detections, and missing task_detections prompts work cleanly', async () => {
  const badCap = prepareInspection({
    route: { selectors: [{ mode: 'explicit', points: ['巡检点001-窗户'] }] },
    detections: ['leaves'],
    timing: 'immediate'
  }, catalog, 'dog-001');
  assert.equal(badCap.routeError?.code, 'POINT_DETECTION');
  assert.match(badCap.text, /巡检点001-窗户.*暂不支持落叶检测/);

  const badWaypoint = prepareInspection({
    route: { selectors: [{ mode: 'explicit', points: ['001起点'] }] },
    detections: ['window'],
    timing: 'immediate'
  }, catalog, 'dog-001');
  assert.equal(badWaypoint.routeError?.code, 'POINT_DETECTION');
  assert.match(badWaypoint.text, /001起点.*暂不支持窗户检测/);

  const mixed = prepareInspection({
    route: {
      selectors: [{
        mode: 'explicit',
        order: 'as_given',
        points: [
          { point: '巡检点001-窗户', detection: 'window' },
          { point: '巡检点001-落叶', detection: 'leaves' },
          { point: '巡检点001-车位', detection: 'parking' },
          { point: '002途径点' }
        ]
      }]
    },
    timing: 'immediate'
  }, catalog, 'dog-001');
  assert.equal(mixed.routeError, undefined);
  assert.deepEqual(mixed.command.points.map(p => [p.pointId, p.detections]), [
    ['pt-window-001', ['window']],
    ['pt-leaves-001', ['leaves']],
    ['pt-parking-001', ['parking']],
    ['wp-002', []]
  ]);
  assert.deepEqual(mixed.command.global_detections, []);
  assert.equal(changedLocation(mixed.command.points, catalog.points, 'dog-001'), undefined);

  // Non-default region route without detections prompts with all 3 point capabilities + all-in-one + routine
  const session = newSession();
  const ask = await handle(session, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'all', filters: { area: ['默认区域1'] } }] }
  }, {}, catalog);
  assert.equal(ask.proposal, undefined);
  assert.deepEqual(session.taskDraft.missing, ['task_detections']);
  assert.ok(ask.slotOptions.some(o => o.label.includes('按各点位能力全部执行')));
  assert.ok(ask.slotOptions.some(o => o.label.includes('窗户检测')));
  assert.ok(ask.slotOptions.some(o => o.label.includes('落叶检测')));
  assert.ok(ask.slotOptions.some(o => o.label.includes('车位检测')));
  assert.ok(ask.slotOptions.some(o => o.label.includes('常规')));
});

test('5. global detection mechanism is retained for future global capabilities and unsupported detections are intercepted', async () => {
  // Default catalog has no enabled global capability; unknown detection is intercepted
  const unknownSession = newSession();
  const blocked = await handle(unknownSession, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'explicit', points: ['001起点'] }] },
    detections: ['illegal_parking']
  }, {}, catalog);
  assert.equal(blocked.errorCode, 'UNSUPPORTED_DETECTION');
  assert.equal(blocked.proposal, undefined);

  // Future catalog with enabled global capabilities exercises single-global dispatch, scope notice, wire serialization, and >1 conflict
  const futureCatalog = {
    ...catalog,
    detectionCatalog: {
      ...detectionCatalog,
      thermal: { code: 'thermal', name: '热成像异常', scope: 'global', enabled: true, defaultOn: false },
      odor: { code: 'odor', name: '气体异味', scope: 'global', enabled: true, defaultOn: false }
    },
    detections: {
      ...detections,
      thermal: '热成像异常',
      odor: '气体异味'
    }
  };

  const singleGlobal = prepareInspection({
    route: { selectors: [{ mode: 'explicit', points: [{ point: '001起点', detection: 'thermal' }] }] },
    timing: 'immediate'
  }, futureCatalog, 'dog-001');
  assert.equal(singleGlobal.routeError, undefined);
  assert.deepEqual(singleGlobal.command.global_detections, ['thermal']);
  assert.deepEqual(singleGlobal.command.points.map(p => p.detections), [[]]);
  assert.ok(singleGlobal.notices?.some(n => n.code === 'GLOBAL_DETECTION_SCOPE'));

  const encoded = encodeRequest('create', singleGlobal.command, { requestId: 'req-global', now: 1_893_456_000_000 });
  assert.equal(encoded.payload.global_detections, 'thermal');
  assert.deepEqual(encoded.payload.points, [{ point: [117.223394, 39.085713], detections: '' }]);

  const conflict = prepareInspection({
    route: { selectors: [{ mode: 'default_route' }] },
    detections: ['thermal', 'odor'],
    timing: 'immediate'
  }, futureCatalog, 'dog-001');
  assert.equal(conflict.routeError?.code, 'GLOBAL_DETECTION_CONFLICT');
});

test('6. always-on fire detection is never dispatched and disable_fire is rejected', async () => {
  const preparedFire = prepareInspection({
    route: { selectors: [{ mode: 'explicit', points: ['001起点'] }] },
    detections: ['fire'],
    timing: 'immediate'
  }, catalog, 'dog-001');
  assert.equal(preparedFire.routeError, undefined);
  assert.deepEqual(preparedFire.command.points.map(p => p.detections), [[]]);
  assert.deepEqual(preparedFire.command.global_detections, []);
  assert.ok(preparedFire.notices?.some(n => n.code === 'FIRE_ALWAYS_ON'));

  const session = newSession();
  const fireTask = await handle(session, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'explicit', points: ['001起点'] }] },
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
    route: { selectors: [{ mode: 'explicit', points: ['001起点'] }] },
    disable_fire: true
  }, {}, catalog);
  assert.equal(blocked.errorCode, 'FIRE_CANNOT_DISABLE');
  assert.equal(blocked.proposal, undefined);
  assert.match(blocked.text, /火情.*默认.*无法关闭/);
});

test('7. live/demo catalogs stay in sync and migratePoints cleans legacy p1~p8 and 1-1~5-3 then writes 15 new points', async () => {
  const live = runtimeCatalog({ GATEWAY_DEVICES: JSON.stringify([{ id: 'dog-001', name: '现场一号狗' }]) });
  assert.equal(live.environment, 'live');
  assert.equal(live.points.length, 15);
  assert.equal(live.defaultRoutes.length, 1);
  assert.deepEqual(live.defaultRoute, EXPECTED_DEFAULT_ROUTE_IDS);
  assert.deepEqual(live.detections, detections);
  assert.deepEqual(capabilitiesOf({ detection: 'window' }), ['window']);
  assert.deepEqual(capabilitiesOf({ detection: 'leaves' }), ['leaves']);
  assert.deepEqual(capabilitiesOf({ detection: 'parking' }), ['parking']);
  assert.deepEqual(capabilitiesOf({ detection: 'fire' }), []);

  // Mock DB with both legacy p1~p8 and legacy 1-1~5-3 rows
  const legacyIds = [
    'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8',
    '1-1', '2-1', '3-1', '4-1', '5-1', '6-1',
    '1-2', '2-2', '3-2',
    '1-3', '2-3', '3-3', '4-3', '5-3'
  ];
  const rows = legacyIds.map((id, idx) => ({
    point_id: id, number: id, name: id, aliases: [], region: '旧区域', regions: [],
    type: '楼宇', coords: { lat: 39.1, lng: 117.1 }, description: id, available_on: [],
    status: 'enabled', detection: 'window', capabilities: [], sort_order: idx + 1
  }));

  const mockDb = {
    async query(sql, params = []) {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.startsWith('CREATE TABLE') || q.startsWith('ALTER TABLE')) return { rows: [] };
      if (q.startsWith('SELECT COUNT(*)::int AS total')) {
        const legacyParam = params[0];
        const marker = params[1];
        return {
          rows: [{
            total: rows.length,
            has_legacy: rows.some(r => legacyParam.includes(r.point_id)),
            has_real: rows.some(r => r.point_id === marker)
          }]
        };
      }
      if (q.startsWith('DELETE FROM inspection_points')) {
        const legacyParam = params[0];
        for (let i = rows.length - 1; i >= 0; i--) {
          if (legacyParam.includes(rows[i].point_id)) rows.splice(i, 1);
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
  assert.equal(rows.length, 15);
  assert.equal(rows.some(r => legacyIds.includes(r.point_id)), false);
  assert.ok(rows.some(r => r.point_id === 'wp-001'));
  assert.ok(rows.some(r => r.point_id === 'pt-window-001'));
  assert.ok(rows.some(r => r.point_id === 'pt-leaves-001'));
  assert.ok(rows.some(r => r.point_id === 'pt-parking-003'));

  const loaded = await readPointCatalog(mockDb, live);
  assert.equal(loaded.points.length, 15);
  assert.equal(loaded.defaultRoutes.length, 1);
  assert.deepEqual(loaded.defaultRoute, EXPECTED_DEFAULT_ROUTE_IDS);
});

test('8. voice hotwords and homophone correction cover new points, region, default route, and detections', () => {
  const prompt = buildVoiceHotwordPrompt(catalog);
  for (const term of [
    '默认区域1',
    '001起点',
    '巡检点001-窗户',
    '巡检点001-落叶',
    '巡检点001-车位',
    '默认路线',
    '窗户检测',
    '落叶检测',
    '车位检测',
    '火情检测'
  ]) {
    assert.ok(prompt.includes(term), `Hotword prompt should include ${term}`);
  }

  assert.equal(correctVoiceTranscript('去默任区域1巡检', catalog).text, '去默认区域1巡检');
  assert.equal(correctVoiceTranscript('走默任路线', catalog).text, '走默认路线');
  assert.equal(correctVoiceTranscript('去001创户查创户检测', catalog).text, '去001窗户查窗户检测');
  assert.equal(correctVoiceTranscript('去001落夜查落夜检测', catalog).text, '去001落叶查落叶检测');
  assert.equal(correctVoiceTranscript('去001车味查车味检测', catalog).text, '去001车位查车位检测');
  assert.equal(correctVoiceTranscript('去幺号窗户看看', catalog).text, '去1号窗户看看');
});

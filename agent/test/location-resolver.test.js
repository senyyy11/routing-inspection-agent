import assert from 'node:assert/strict';
import test from 'node:test';
import { catalog } from '../backend/catalog.js';
import { resolveLocation } from '../agent/semantic/location-resolver.js';

test('aliases, normalization, and pinyin resolve without losing the original query', () => {
  for (const [query, pointId, method] of [['咖啡厅', 'p1', 'alias'], ['  东 门  ', 'p2', 'normalized'], ['dong men', 'p2', 'pinyin']]) {
    const result = resolveLocation(query, catalog.points, { deviceId: 'dog-001' });
    assert.equal(result.query, query);
    assert.equal(result.status, 'resolved');
    assert.equal(result.candidates[0].point_id, pointId);
    assert.equal(result.candidates[0].match_by, method);
  }
});

test('ambiguous or missing names return scoped candidates without guessing a destination', () => {
  const points = [...catalog.points,
    { ...catalog.points[0], id: 'p9', point_id: 'p9', name: '西区咖啡厅', area: '西区', region: '西区' },
    { ...catalog.points[0], id: 'p10', point_id: 'p10', name: '其他咖啡厅', status: 'disabled' },
    { ...catalog.points[0], id: 'p11', point_id: 'p11', name: '仅二号狗咖啡厅', available_on: ['dog-002'] }];
  const result = resolveLocation('咖啡厅', points, { deviceId: 'dog-001' });
  assert.equal(result.status, 'ambiguous');
  assert.deepEqual(result.candidates.map(item => item.point_id), ['p1', 'p9']);
  const missing = resolveLocation('新建大楼', points, { deviceId: 'dog-001', region: '东区' });
  assert.equal(missing.status, 'not_found');
  assert.ok(missing.candidates.length > 0 && missing.candidates.every(item => item.region === '东区'));
});

test('an exact disabled point is not silently redirected to a similar enabled point', () => {
  const points = [{ ...catalog.points[0], status: 'disabled' },
    { ...catalog.points[0], id: 'p9', point_id: 'p9', name: '咖啡馆', aliases: [] }];
  const result = resolveLocation('咖啡厅', points, { deviceId: 'dog-001' });
  assert.equal(result.status, 'not_found');
  assert.deepEqual(result.candidates.map(item => item.point_id), ['p9']);
});

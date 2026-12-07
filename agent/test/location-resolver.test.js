import assert from 'node:assert/strict';
import test from 'node:test';
import { catalog } from '../backend/catalog.js';
import { resolveLocation } from '../agent/semantic/location-resolver.js';

test('aliases, normalization, and pinyin resolve without losing the original query', () => {
  for (const [query, pointId, method] of [['咖啡店', '1-3', 'alias'], ['  东 门  ', '4-3', 'normalized'], ['dong men', '4-3', 'pinyin']]) {
    const result = resolveLocation(query, catalog.points, { deviceId: 'dog-001' });
    assert.equal(result.query, query);
    assert.equal(result.status, 'resolved');
    assert.equal(result.candidates[0].point_id, pointId);
    assert.equal(result.candidates[0].match_by, method);
  }
});

test('ambiguous or missing names return scoped candidates without guessing a destination', () => {
  const cafe = catalog.points.find(p => p.point_id === '1-3');
  const points = [...catalog.points,
    { ...cafe, id: '9-1', point_id: '9-1', name: '二楼咖啡厅', aliases: ['咖啡厅'], regions: ['105号楼'], region: '105号楼', area: '105号楼' },
    { ...cafe, id: '9-2', point_id: '9-2', name: '其他咖啡厅', aliases: ['咖啡厅'], status: 'disabled' },
    { ...cafe, id: '9-3', point_id: '9-3', name: '仅二号狗咖啡厅', aliases: ['咖啡厅'], available_on: ['dog-002'] }];
  const result = resolveLocation('咖啡厅', points, { deviceId: 'dog-001' });
  assert.equal(result.status, 'ambiguous');
  assert.deepEqual(result.candidates.map(item => item.point_id), ['1-3', '9-1']);
  const missing = resolveLocation('新建大楼', points, { deviceId: 'dog-001', region: '105号楼' });
  assert.equal(missing.status, 'not_found');
  assert.ok(missing.candidates.length > 0 && missing.candidates.every(item => item.regions.includes('105号楼')));
});

test('an exact disabled point is not silently redirected to a similar enabled point', () => {
  const cafe = catalog.points.find(p => p.point_id === '1-3');
  const points = [{ ...cafe, status: 'disabled' },
    { ...cafe, id: '9-1', point_id: '9-1', name: '咖啡馆', aliases: [] }];
  const result = resolveLocation('咖啡厅', points, { deviceId: 'dog-001' });
  assert.equal(result.status, 'not_found');
  assert.deepEqual(result.candidates.map(item => item.point_id), ['9-1']);
});

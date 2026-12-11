import assert from 'node:assert/strict';
import test from 'node:test';
import { catalog } from '../backend/catalog.js';
import { resolveLocation } from '../agent/semantic/location-resolver.js';

test('aliases, normalization, and pinyin resolve without losing the original query', () => {
  for (const [query, pointId, method] of [
    ['001窗户', 'pt-window-001', 'alias'],
    ['  巡检点 001 - 窗户  ', 'pt-window-001', 'normalized'],
    ['qi dian', 'wp-001', 'pinyin']
  ]) {
    const result = resolveLocation(query, catalog.points, { deviceId: 'dog-001' });
    assert.equal(result.query, query);
    assert.equal(result.status, 'resolved');
    assert.equal(result.candidates[0].point_id, pointId);
    assert.equal(result.candidates[0].match_by, method);
  }
});

test('ambiguous or missing names return scoped candidates without guessing a destination', () => {
  const leaves1 = catalog.points.find(p => p.point_id === 'pt-leaves-001');
  const points = [...catalog.points,
    { ...leaves1, id: 'pt-leaves-901', point_id: 'pt-leaves-901', name: '二楼落叶点', aliases: ['1号落叶'], regions: ['默认区域1'], region: '默认区域1', area: '默认区域1' },
    { ...leaves1, id: 'pt-leaves-902', point_id: 'pt-leaves-902', name: '停用落叶点', aliases: ['1号落叶'], status: 'disabled' },
    { ...leaves1, id: 'pt-leaves-903', point_id: 'pt-leaves-903', name: '仅二号狗落叶点', aliases: ['1号落叶'], available_on: ['dog-002'] }];
  const result = resolveLocation('1号落叶', points, { deviceId: 'dog-001' });
  assert.equal(result.status, 'ambiguous');
  assert.deepEqual(result.candidates.map(item => item.point_id), ['pt-leaves-001', 'pt-leaves-901']);
  const missing = resolveLocation('新建大楼', points, { deviceId: 'dog-001', region: '默认区域1' });
  assert.equal(missing.status, 'not_found');
  assert.ok(missing.candidates.length > 0 && missing.candidates.every(item => item.regions.includes('默认区域1')));
});

test('an exact disabled point is not silently redirected to a similar enabled point', () => {
  const win1 = catalog.points.find(p => p.point_id === 'pt-window-001');
  const points = [{ ...win1, status: 'disabled' },
    { ...win1, id: 'pt-window-901', point_id: 'pt-window-901', name: '巡检点001窗户区', aliases: [] }];
  const result = resolveLocation('巡检点001-窗户', points, { deviceId: 'dog-001' });
  assert.equal(result.status, 'not_found');
  assert.deepEqual(result.candidates.map(item => item.point_id), ['pt-window-901']);
});

test('Chinese two-digit numbers, hundred-digit numbers, and 幺/〇 variants resolve accurately', () => {
  const customPoints = [
    ...catalog.points,
    { id: 'p10', point_id: 'p10', number: '10号点', name: '10号点', aliases: ['10号点位'], regions: ['默认区域1'], region: '默认区域1', area: '默认区域1', status: 'enabled', available_on: [] },
    { id: 'p14', point_id: 'p14', number: '14号点', name: '14号点', aliases: ['14号点位'], regions: ['默认区域1'], region: '默认区域1', area: '默认区域1', status: 'enabled', available_on: [] },
    { id: 'p23', point_id: 'p23', number: '23号点', name: '23号点', aliases: ['23号点位'], regions: ['默认区域1'], region: '默认区域1', area: '默认区域1', status: 'enabled', available_on: [] },
    { id: 'p105', point_id: 'p105', number: '105号点', name: '105号点', aliases: [], regions: ['默认区域1'], region: '默认区域1', area: '默认区域1', status: 'enabled', available_on: [] }
  ];
  for (const [query, expectedId] of [
    ['十号点', 'p10'],
    ['十四号点位', 'p14'],
    ['二十三号点', 'p23'],
    ['幺零五号点', 'p105'],
    ['幺〇五号点', 'p105'],
    ['一百零五号点', 'p105'],
    ['幺号窗户', 'pt-window-001'],
    ['二号落叶', 'pt-leaves-002'],
    ['三号车位', 'pt-parking-003']
  ]) {
    const res = resolveLocation(query, customPoints, { deviceId: 'dog-001' });
    assert.equal(res.status, 'resolved', `expected ${query} to resolve`);
    assert.equal(res.candidates[0].point_id, expectedId);
  }
});

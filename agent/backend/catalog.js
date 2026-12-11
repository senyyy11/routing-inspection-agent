import { inspectionSkill } from '../agent/inspection-skill.js';

export const detectionCatalog = Object.freeze({
  window: Object.freeze({ code: 'window', name: '窗户检测', scope: 'point', enabled: true, defaultOn: false }),
  leaves: Object.freeze({ code: 'leaves', name: '落叶检测', scope: 'point', enabled: true, defaultOn: false }),
  parking: Object.freeze({ code: 'parking', name: '车位检测', scope: 'point', enabled: true, defaultOn: false }),
  fire: Object.freeze({ code: 'fire', name: '火情检测', scope: 'always_on', enabled: true, defaultOn: true })
});

export const detections = Object.freeze(
  Object.fromEntries(
    Object.values(detectionCatalog)
      .filter(item => item.enabled)
      .map(item => [item.code, item.name])
  )
);

export function regionsOf(point) {
  if (Array.isArray(point?.regions)) {
    const list = [...new Set(point.regions.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim()))];
    if (list.length) return list;
  }
  const single = point?.region ?? point?.area;
  return typeof single === 'string' && single.trim() ? [single.trim()] : [];
}

export function capabilitiesOf(point) {
  if (Array.isArray(point?.capabilities) && point.capabilities.length) {
    return [...new Set(point.capabilities.filter(c => typeof c === 'string' && c.trim()).map(c => c.trim()))];
  }
  if (typeof point?.detection === 'string' && detectionCatalog[point.detection]?.scope === 'point') {
    return [point.detection];
  }
  return [];
}

export function catalogPoint(point) {
  const regions = regionsOf(point);
  const capabilities = capabilitiesOf(point);
  const hasCoords = Number.isFinite(point?.coords?.lat) && Number.isFinite(point?.coords?.lng);
  return {
    ...point,
    id: point.point_id,
    regions,
    region: regions.join('、'),
    area: regions[0] ?? '',
    capabilities,
    ...(hasCoords && { lat: point.coords.lat, lng: point.coords.lng })
  };
}

function seed(pointId, name, coords, aliases, regions, type, description, capabilities = []) {
  const normalizedRegions = [...new Set(regions)];
  const normalizedCaps = [...new Set(capabilities)];
  const [lng, lat] = coords;
  return {
    point_id: pointId,
    number: pointId,
    name,
    aliases: [...new Set([name, ...aliases])],
    regions: normalizedRegions,
    region: normalizedRegions.join('、'),
    type,
    coords: Number.isFinite(lng) && Number.isFinite(lat) ? { lng, lat } : null,
    description,
    capabilities: normalizedCaps,
    detection: normalizedCaps[0] ?? '',
    available_on: [],
    status: 'enabled'
  };
}

export const defaultRoutes = [
  {
    id: 'default_1',
    name: '默认路线',
    aliases: ['默认路线', '默认路线1', '常规路线'],
    points: [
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
    ]
  }
];

export const pointSeeds = [
  seed('wp-001', '001起点', [117.223394, 39.085713], ['起点', '1号起点', '一号起点'], ['默认区域1'], '起点', '默认区域1起点', []),
  seed('pt-window-001', '巡检点001-窗户', [117.223005, 39.085699], ['001窗户', '001-窗户', '1号窗户', '一号窗户', '窗户001'], ['默认区域1'], '窗户点', '默认区域1窗户检测点001', ['window']),
  seed('pt-window-002', '巡检点002-窗户', [117.222665, 39.085691], ['002窗户', '002-窗户', '2号窗户', '二号窗户', '窗户002'], ['默认区域1'], '窗户点', '默认区域1窗户检测点002', ['window']),
  seed('pt-window-003', '巡检点003-窗户', [117.222324, 39.085685], ['003窗户', '003-窗户', '3号窗户', '三号窗户', '窗户003'], ['默认区域1'], '窗户点', '默认区域1窗户检测点003', ['window']),
  seed('wp-002', '002途径点', [117.221985, 39.085690], ['途径点002', '2号途径点', '二号途径点'], ['默认区域1'], '途径点', '默认区域1途径点002', []),
  seed('pt-leaves-001', '巡检点001-落叶', [117.221985, 39.085628], ['巡检点001-枯叶', '001落叶', '001-落叶', '001枯叶', '001-枯叶', '1号落叶', '一号落叶', '落叶001'], ['默认区域1'], '落叶点', '默认区域1落叶检测点001', ['leaves']),
  seed('pt-leaves-002', '巡检点002-落叶', [117.221983, 39.085509], ['巡检点002-枯叶', '002落叶', '002-落叶', '002枯叶', '002-枯叶', '2号落叶', '二号落叶', '落叶002'], ['默认区域1'], '落叶点', '默认区域1落叶检测点002', ['leaves']),
  seed('wp-003', '003途径点', [117.221983, 39.085343], ['途径点003', '3号途径点', '三号途径点'], ['默认区域1'], '途径点', '默认区域1途径点003', []),
  seed('pt-window-004', '巡检点004-窗户', [117.222338, 39.085344], ['004窗户', '004-窗户', '4号窗户', '四号窗户', '窗户004'], ['默认区域1'], '窗户点', '默认区域1窗户检测点004', ['window']),
  seed('pt-window-005', '巡检点005-窗户', [117.222679, 39.085348], ['005窗户', '005-窗户', '5号窗户', '五号窗户', '窗户005'], ['默认区域1'], '窗户点', '默认区域1窗户检测点005', ['window']),
  seed('pt-window-006', '巡检点006-窗户', [117.222995, 39.085342], ['006窗户', '006-窗户', '6号窗户', '六号窗户', '窗户006'], ['默认区域1'], '窗户点', '默认区域1窗户检测点006', ['window']),
  seed('wp-004', '004途径点', [117.223391, 39.085344], ['途径点004', '4号途径点', '四号途径点'], ['默认区域1'], '途径点', '默认区域1途径点004', []),
  seed('pt-parking-001', '巡检点001-车位', [117.223393, 39.085442], ['001车位', '001-车位', '1号车位', '一号车位', '车位001'], ['默认区域1'], '车位点', '默认区域1车位检测点001', ['parking']),
  seed('pt-parking-002', '巡检点002-车位', [117.223395, 39.085530], ['002车位', '002-车位', '2号车位', '二号车位', '车位002'], ['默认区域1'], '车位点', '默认区域1车位检测点002', ['parking']),
  seed('pt-parking-003', '巡检点003-车位', [117.223400, 39.085612], ['003车位', '003-车位', '3号车位', '三号车位', '车位003'], ['默认区域1'], '车位点', '默认区域1车位检测点003', ['parking'])
];

export const catalog = {
  skills: { inspection: inspectionSkill },
  devices: [{ id: 'dog-001', name: '一号狗' }, { id: 'dog-002', name: '二号狗' }],
  detectionCatalog,
  detections,
  points: pointSeeds.map(catalogPoint),
  defaultRoutes,
  defaultRoute: defaultRoutes[0].points
};

export function runtimeCatalog(env) {
  let devices;
  try {
    devices = JSON.parse(env.GATEWAY_DEVICES ?? '[]');
  } catch {
    throw new Error('GATEWAY_DEVICES 必须是 JSON 数组。');
  }
  if (!Array.isArray(devices) || devices.some(d => typeof d?.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(d.id)
    || typeof d.name !== 'string' || !d.name.trim()) || new Set(devices.map(d => d.id)).size !== devices.length) {
    throw new Error('GATEWAY_DEVICES 中每台设备需要唯一的 id（字母、数字、下划线或短横线）和名称 name。');
  }
  return { ...catalog, devices: devices.map(({ id, name }) => ({ id, name })), environment: 'live' };
}

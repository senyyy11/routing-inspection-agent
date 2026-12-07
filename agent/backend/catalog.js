import { inspectionSkill } from '../agent/inspection-skill.js';

export const detectionCatalog = Object.freeze({
  window: Object.freeze({ code: 'window', name: '开关窗', scope: 'point', enabled: true, defaultOn: false }),
  leaves: Object.freeze({ code: 'leaves', name: '落叶', scope: 'global', enabled: true, defaultOn: false }),
  fire: Object.freeze({ code: 'fire', name: '火情', scope: 'always_on', enabled: true, defaultOn: true }),
  illegal_parking: Object.freeze({ code: 'illegal_parking', name: '车辆违停', scope: 'global', enabled: false, defaultOn: false })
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

function seed(pointId, name, aliases, regions, type, description, capabilities = []) {
  const normalizedRegions = [...new Set(regions)];
  const normalizedCaps = [...new Set(capabilities)];
  return {
    point_id: pointId,
    number: pointId,
    name,
    aliases: [...new Set([pointId, `${pointId}号点`, ...aliases])],
    regions: normalizedRegions,
    region: normalizedRegions.join('、'),
    type,
    coords: null,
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
    name: '默认路线1',
    aliases: ['路线1', '1号路线', '一号路线', '105号楼路线'],
    points: ['1-1', '2-1', '3-1', '4-1', '5-1', '6-1']
  },
  {
    id: 'default_2',
    name: '默认路线2',
    aliases: ['路线2', '2号路线', '二号路线'],
    points: ['1-2', '2-2', '3-2', '4-1', '5-1', '6-1']
  }
];

export const pointSeeds = [
  seed('1-1', '105号楼南侧西', ['105南侧西', '105号楼南西', '105号楼西南面', '105号楼西南角', '105西南面'], ['105号楼'], '楼宇', '105号楼南侧西巡检点', ['window']),
  seed('2-1', '105号楼南侧中', ['105南侧中', '105号楼南中', '105号楼正南面', '105号楼南面中间', '105正南面'], ['105号楼'], '楼宇', '105号楼南侧中巡检点', ['window']),
  seed('3-1', '105号楼南侧东', ['105南侧东', '105号楼南东', '105号楼东南面', '105号楼东南角', '105东南面'], ['105号楼'], '楼宇', '105号楼南侧东巡检点', ['window']),
  seed('4-1', '105号楼北侧东', ['105北侧东', '105号楼北东', '105号楼东北面', '105号楼东北角', '105东北面'], ['105号楼'], '楼宇', '105号楼北侧东巡检点', ['window']),
  seed('5-1', '105号楼北侧中', ['105北侧中', '105号楼北中', '105号楼正北面', '105号楼北面中间', '105正北面'], ['105号楼'], '楼宇', '105号楼北侧中巡检点', ['window']),
  seed('6-1', '105号楼北侧西', ['105北侧西', '105号楼北西', '105号楼西北面', '105号楼西北角', '105西北面'], ['105号楼'], '楼宇', '105号楼北侧西巡检点', ['window']),
  seed('1-2', '106号楼北侧西', ['106北侧西', '106号楼北西', '106号楼西北面', '106号楼西北角', '106西北面'], ['106号楼'], '楼宇', '106号楼北侧西巡检点', ['window']),
  seed('2-2', '106号楼北侧中', ['106北侧中', '106号楼北中', '106号楼正北面', '106号楼北面中间', '106正北面'], ['106号楼'], '楼宇', '106号楼北侧中巡检点', ['window']),
  seed('3-2', '106号楼北侧东', ['106北侧东', '106号楼北东', '106号楼东北面', '106号楼东北角', '106东北面'], ['106号楼'], '楼宇', '106号楼北侧东巡检点', ['window']),
  seed('1-3', '咖啡厅', ['咖啡店', '咖啡馆'], ['咖啡厅', '篮球场'], '咖啡厅', '咖啡厅与篮球场周边巡检点', []),
  seed('2-3', '篮球场过道', ['过道', '篮球场过道', '喷泉过道', '篮球场喷泉过道'], ['喷泉', '篮球场'], '通道', '篮球场与喷泉连接过道', []),
  seed('3-3', '国旗杆', ['旗杆'], ['喷泉'], '广场', '喷泉区域国旗杆巡检点', []),
  seed('4-3', '东门', [], ['东门'], '出入口', '园区东门出入口巡检点', []),
  seed('5-3', '北门', [], ['北门'], '出入口', '园区北门出入口巡检点', [])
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

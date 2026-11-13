import { inspectionSkill } from '../core/inspection-skill.js';

// DEVICE_STUB: sample coordinates and capabilities await the device handbook.
export function catalogPoint(point) {
  return { ...point, id: point.point_id, area: point.region, lat: point.coords?.lat, lng: point.coords?.lng };
}

function seed(number, name, aliases, region, type, coords, description, detection) {
  return { point_id: `p${number}`, number: `${number}号点`, name, aliases: [...aliases, `${number}号点`],
    region, type, coords: { lat: coords[0], lng: coords[1] }, description, detection,
    available_on: ['dog-001', 'dog-002'], status: 'enabled' };
}

export const pointSeeds = [
  seed(1, '转角咖啡', ['咖啡厅', '咖啡店', '一号点'], '东区', '咖啡店', [39.101, 117.101], '东区咖啡店巡检点', 'window'),
  seed(2, '东门', ['二号点'], '东区', '出入口', [39.102, 117.102], '东区出入口巡检点', 'leaves'),
  seed(3, '广场', [], '西区', '广场', [39.103, 117.103], '西区广场巡检点', 'crowd'),
  seed(4, '仓库', [], '西区', '仓储', [39.104, 117.104], '西区仓库巡检点', 'fire'),
  seed(5, '连廊', [], '东区', '通道', [39.105, 117.105], '东区连廊巡检点', 'smoke'),
  seed(6, '南门', [], '南区', '出入口', [39.106, 117.106], '南区出入口巡检点', 'leaves'),
  seed(7, '停车区', [], '南区', '停车', [39.107, 117.107], '南区停车巡检点', 'fire'),
  seed(8, '北楼', [], '北区', '楼宇', [39.108, 117.108], '北区楼宇巡检点', 'window')
];

export const catalog = {
  skills: { inspection: inspectionSkill },
  devices: [{ id: 'dog-001', name: '一号狗' }, { id: 'dog-002', name: '二号狗' }],
  detections: { window: '开关窗', leaves: '落叶', crowd: '人员聚集', fire: '火情', smoke: '烟雾' },
  points: pointSeeds.map(catalogPoint),
  defaultRoute: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8']
};

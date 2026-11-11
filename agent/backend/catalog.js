// DEVICE_STUB: sample coordinates, aliases, capabilities and route await the device handbook.
export const catalog = {
  devices: [{ id: 'dog-001', name: '一号狗' }, { id: 'dog-002', name: '二号狗' }],
  detections: { window: '开关窗', leaves: '落叶', crowd: '人员聚集', fire: '火情', smoke: '烟雾' },
  points: [
    { id: 'p1', name: '转角咖啡', aliases: ['咖啡店', '1号点', '一号点'], area: '东区', lat: 39.101, lng: 117.101, detection: 'window' },
    { id: 'p2', name: '东门', aliases: ['2号点', '二号点'], area: '东区', lat: 39.102, lng: 117.102, detection: 'leaves' },
    { id: 'p3', name: '广场', aliases: ['3号点'], area: '西区', lat: 39.103, lng: 117.103, detection: 'crowd' },
    { id: 'p4', name: '仓库', aliases: ['4号点'], area: '西区', lat: 39.104, lng: 117.104, detection: 'fire' },
    { id: 'p5', name: '连廊', aliases: ['5号点'], area: '东区', lat: 39.105, lng: 117.105, detection: 'smoke' },
    { id: 'p6', name: '南门', aliases: ['6号点'], area: '南区', lat: 39.106, lng: 117.106, detection: 'leaves' },
    { id: 'p7', name: '停车区', aliases: ['7号点'], area: '南区', lat: 39.107, lng: 117.107, detection: 'fire' },
    { id: 'p8', name: '北楼', aliases: ['8号点'], area: '北区', lat: 39.108, lng: 117.108, detection: 'window' }
  ],
  defaultRoute: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8']
};

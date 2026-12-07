const DETECTION_LABELS = Object.freeze({
  window: '开关窗检测',
  leaves: '落叶检测',
  fire: '火情检测',
  illegal_parking: '车辆违停检测'
});

export const intentSeeds = Object.freeze([
  // --- create (submit_task): 16 colloquial positive examples ---
  { id: 'create-01', intent: 'create', ruleGroup: 'route', text: '现在去105号楼南侧西瞅一眼，看看窗户关上没。', exampleOutput: '{"intent":"submit_task","mode":"new","timing":"immediate","detections":["window"],"route":{"selectors":[{"mode":"explicit","points":["105号楼南侧西"]}]}}' },
  { id: 'create-02', intent: 'create', ruleGroup: 'route', text: '106号楼北侧东那边的窗户开着还是关着？让狗现在过去看一下。' },
  { id: 'create-03', intent: 'create', ruleGroup: 'route', text: '下午三点去105号楼查一下开关窗。' },
  { id: 'create-04', intent: 'create', ruleGroup: 'route', text: '明早八点去106号楼查一下有没有窗户没关，查两遍。' },
  { id: 'create-05', intent: 'create', ruleGroup: 'route', text: '马上去1-1号点看窗户有没有敞着，这单优先级调高。' },
  { id: 'create-06', intent: 'create', ruleGroup: 'route', text: '现在去东门看看，地上落叶多不多。' },
  { id: 'create-07', intent: 'create', ruleGroup: 'route', text: '让狗马上去北门瞧瞧，看门口是不是堆了不少树叶。' },
  { id: 'create-08', intent: 'create', ruleGroup: 'route', text: '现在去篮球场和喷泉查一遍落叶。' },
  { id: 'create-09', intent: 'create', ruleGroup: 'route', text: '帮我去国旗杆看看落叶，这事不急，优先级放低。' },
  { id: 'create-10', intent: 'create', ruleGroup: 'route', text: '现在去东门转一圈，看看有没有车辆违停。', note: '车辆违停检测当前暂未开放，需识别意图为 create 后在业务校验中拦截' },
  { id: 'create-11', intent: 'create', ruleGroup: 'route', text: '帮我去北门看下有没有乱停车的违停车辆。' },
  { id: 'create-12', intent: 'create', ruleGroup: 'route', text: '现在去咖啡厅看看有没有起火或者明火。' },
  { id: 'create-13', intent: 'create', ruleGroup: 'route', text: '让狗马上到篮球场过道看一下有没有火情，这单优先级设高。' },
  { id: 'create-14', intent: 'create', ruleGroup: 'route', text: '走默认路线1，查一下开关窗和落叶。' },
  { id: 'create-15', intent: 'create', ruleGroup: 'route', text: '现在走默认路线2巡检一圈。' },
  { id: 'create-16', intent: 'create', ruleGroup: 'route', text: '咖啡厅那块现在派狗过去巡一圈。' },

  // --- create_schedule: 10 colloquial examples ---
  { id: 'sched-create-01', intent: 'create_schedule', ruleGroup: 'schedule', text: '每天早上八点去105号楼查开关窗。', exampleOutput: '{"intent":"create_schedule","mode":"new","recurrence":{"cron":"0 8 * * *"},"detections":["window"],"route":{"selectors":[{"mode":"all","filters":{"area":["105号楼"]}}]}}' },
  { id: 'sched-create-02', intent: 'create_schedule', ruleGroup: 'schedule', text: '帮我建一个定时巡检任务，工作日每天下午三点巡检106号楼查开关窗。' },
  { id: 'sched-create-03', intent: 'create_schedule', ruleGroup: 'schedule', text: '每周一到周五晚上九点自动去东门查火情。' },
  { id: 'sched-create-04', intent: 'create_schedule', ruleGroup: 'schedule', text: '以后每天中午十二点让狗去喷泉和国旗杆看落叶。' },
  { id: 'sched-create-05', intent: 'create_schedule', ruleGroup: 'schedule', text: '设一个每日定时计划，早上七点半走默认路线1查开关窗。' },
  { id: 'sched-create-06', intent: 'create_schedule', ruleGroup: 'schedule', text: '每逢周六周日上午十点去篮球场查落叶。' },
  { id: 'sched-create-07', intent: 'create_schedule', ruleGroup: 'schedule', text: '从明天开始每天傍晚六点去东门和北门查落叶。' },
  { id: 'sched-create-08', intent: 'create_schedule', ruleGroup: 'schedule', text: '创建一个定期巡检规则，每晚十点去105号楼南侧西检查窗户。' },
  { id: 'sched-create-09', intent: 'create_schedule', ruleGroup: 'schedule', text: '安排个长期定时任务，每天上午九点走默认路线2。' },
  { id: 'sched-create-10', intent: 'create_schedule', ruleGroup: 'schedule', text: '每周三下午四点固定派二号狗去咖啡厅巡检一次。' },

  // --- update_schedule: 8 colloquial examples ---
  { id: 'sched-update-01', intent: 'update_schedule', ruleGroup: 'schedule', text: '把每天早上的定时巡检时间改成九点半。' },
  { id: 'sched-update-02', intent: 'update_schedule', ruleGroup: 'schedule', text: '修改一下刚才那个定时任务，顺便加上北门。' },
  { id: 'sched-update-03', intent: 'update_schedule', ruleGroup: 'schedule', text: '把105号楼每日巡检规则的优先级调成高。' },
  { id: 'sched-update-04', intent: 'update_schedule', ruleGroup: 'schedule', text: '暂停每周一到周五的定时巡检计划。' },
  { id: 'sched-update-05', intent: 'update_schedule', ruleGroup: 'schedule', text: '恢复之前暂停的默认路线1定时巡检。' },
  { id: 'sched-update-06', intent: 'update_schedule', ruleGroup: 'schedule', text: '删掉每天晚上十点去106号楼的定时规则。' },
  { id: 'sched-update-07', intent: 'update_schedule', ruleGroup: 'schedule', text: '定时任务的截止日期延后到月底吧。' },
  { id: 'sched-update-08', intent: 'update_schedule', ruleGroup: 'schedule', text: '调整一下那个周期巡检，把篮球场过道去掉。' },

  // --- query (including negative & compound counter-examples): 18 examples ---
  { id: 'query-01', intent: 'query', ruleGroup: 'query', text: '这台机器狗现在空着吗？', exampleOutput: '{"intent":"query","queries":[{"subject":"device","ref":{"kind":"none"},"attributes":["status"]}]}' },
  { id: 'query-02', intent: 'query', ruleGroup: 'query', text: '狗现在在充电，还是已经能出去巡了？' },
  { id: 'query-03', intent: 'query', ruleGroup: 'query', text: '一号狗现在电量还有多少？' },
  { id: 'query-04', intent: 'query', ruleGroup: 'query', text: '刚才那单查窗户的，查到哪儿了？' },
  { id: 'query-05', intent: 'query', ruleGroup: 'query', text: '北门那单查落叶的做完了吗？' },
  { id: 'query-06', intent: 'query', ruleGroup: 'query', text: '105号楼这趟查开关窗的，有没有报过警？' },
  { id: 'query-07', intent: 'query', ruleGroup: 'query', text: '帮我翻一下这次去国旗杆巡检的报警记录。' },
  { id: 'query-08', intent: 'query', ruleGroup: 'query', text: '这趟去东门查落叶，有没有出过告警？' },
  { id: 'query-09', intent: 'query', ruleGroup: 'query', text: '把刚才巡检拍的抓拍图片发来看看。' },
  { id: 'query-10', intent: 'query', ruleGroup: 'query', text: '现在配置了哪些巡检点位和默认路线？' },
  { id: 'query-11', intent: 'query', ruleGroup: 'query', text: '看看最近几次定时巡检的运行记录怎么样。' },
  // Negative & compound counter-examples (MUST route to query, NOT cancel/create)
  { id: 'query-neg-01', intent: 'query', ruleGroup: 'query', isCounterExample: true, note: '否定取消，仅查询任务进度', text: '不要取消，只查进度。', exampleOutput: '{"intent":"query","queries":[{"subject":"task","ref":{"kind":"current"},"attributes":["progress","status"]}]}' },
  { id: 'query-neg-02', intent: 'query', ruleGroup: 'query', isCounterExample: true, note: '否定取消，仅看进度', text: '先别取消，帮我看一下刚才那单查到哪儿了。' },
  { id: 'query-neg-03', intent: 'query', ruleGroup: 'query', isCounterExample: true, note: '否定打断，仅查询设备状态', text: '别打断，只看一号狗现在在干嘛。' },
  { id: 'query-neg-04', intent: 'query', ruleGroup: 'query', isCounterExample: true, note: '先查询设备，不下发任务', text: '先查设备状态再决定去哪。' },
  { id: 'query-neg-05', intent: 'query', ruleGroup: 'query', isCounterExample: true, note: '只查询不新建', text: '只查询不要下发任务，看看二号狗电量和当前任务。' },
  { id: 'query-neg-06', intent: 'query', ruleGroup: 'query', isCounterExample: true, note: '否定下发，仅查询设备告警', text: '不用下发新任务，查一下设备有没有告警。' },
  { id: 'query-neg-07', intent: 'query', ruleGroup: 'query', isCounterExample: true, note: '否定新建，仅查看定时巡检规则列表', text: '别新建任务了，帮我看看有哪些定时巡检规则。' },

  // --- cancel: 9 colloquial examples ---
  { id: 'cancel-01', intent: 'cancel', ruleGroup: 'query', text: '取消这个巡检任务。', exampleOutput: '{"intent":"cancel","target":"bound"}' },
  { id: 'cancel-02', intent: 'cancel', ruleGroup: 'query', text: '请取消当前任务。' },
  { id: 'cancel-03', intent: 'cancel', ruleGroup: 'query', text: '把刚才那单巡检停掉吧。' },
  { id: 'cancel-04', intent: 'cancel', ruleGroup: 'query', text: '正在跑的这趟任务不做了，直接撤掉。' },
  { id: 'cancel-05', intent: 'cancel', ruleGroup: 'query', text: '终止排队中的105号楼开关窗巡检。' },
  { id: 'cancel-06', intent: 'cancel', ruleGroup: 'query', text: '让机器狗停止当前巡检任务。' },
  { id: 'cancel-07', intent: 'cancel', ruleGroup: 'query', text: '把预约去106号楼的那单取消掉。' },
  { id: 'cancel-08', intent: 'cancel', ruleGroup: 'query', text: '先取消刚才提交的任务，不去巡了。' },
  { id: 'cancel-09', intent: 'cancel', ruleGroup: 'query', text: '帮我把一号狗正在执行的任务取消。' },

  // --- chat: 8 colloquial examples ---
  { id: 'chat-01', intent: 'chat', ruleGroup: 'base', text: '你好，请问你能帮我做什么？', exampleOutput: '{"intent":"chat","reply":"你好，我可以帮你发起巡检、查询设备或任务状态以及管理定时巡检。"}' },
  { id: 'chat-02', intent: 'chat', ruleGroup: 'base', text: '早上好！' },
  { id: 'chat-03', intent: 'chat', ruleGroup: 'base', text: '好的，谢谢你。' },
  { id: 'chat-04', intent: 'chat', ruleGroup: 'base', text: '明白了，辛苦了。' },
  { id: 'chat-05', intent: 'chat', ruleGroup: 'base', text: '这个巡检助手支持哪些功能？' },
  { id: 'chat-06', intent: 'chat', ruleGroup: 'base', text: '先不用操作，我再想想。' },
  { id: 'chat-07', intent: 'chat', ruleGroup: 'base', text: '没别的事了，再见。' },
  { id: 'chat-08', intent: 'chat', ruleGroup: 'base', text: '收到，回头需要巡检再叫你。' }
]);

export const detectionSeeds = Object.freeze([
  {
    id: 'detection:window',
    code: 'window',
    name: '开关窗',
    supported: true,
    synonyms: ['开关窗', '窗户', '窗子', '关窗', '开窗', '窗户关了没', '窗户有没有敞着', '窗关严了没'],
    terms: ['开关窗', '窗户', '关窗', '开窗', 'window'],
    text: '开关窗检测 window 窗户 窗子 关窗 开窗 窗户关上没 窗户开着还是关着 窗户有没有敞着 窗关严了没'
  },
  {
    id: 'detection:leaves',
    code: 'leaves',
    name: '落叶',
    supported: true,
    synonyms: ['落叶', '树叶', '叶子', '枯叶', '地上落叶', '堆了不少树叶'],
    terms: ['落叶', '树叶', '叶子', 'leaves'],
    text: '落叶检测 leaves 落叶 树叶 叶子 枯叶 地上落叶多不多 堆了不少树叶 掉叶子'
  },
  {
    id: 'detection:fire',
    code: 'fire',
    name: '火情',
    supported: true,
    synonyms: ['火情', '起火', '明火', '火苗', '着火', '火灾', '失火', '火源'],
    terms: ['火情', '起火', '明火', '火苗', '着火', 'fire'],
    text: '火情检测 fire 火情 起火 明火 火苗 着火 火灾 失火 火源 有没有起火的迹象'
  },
  {
    id: 'detection:illegal_parking',
    code: 'illegal_parking',
    name: '车辆违停',
    supported: false,
    synonyms: ['车辆违停', '违停', '乱停车', '违规停车', '违章停车', '禁停区停车'],
    terms: ['车辆违停', '违停', '乱停车', '违规停车', 'illegal_parking'],
    text: '车辆违停检测 illegal_parking 车辆违停 违停 乱停车 违规停车 违章停车 禁停区有没有车乱停'
  }
]);

export const routeGroupSeeds = Object.freeze([
  {
    id: 'group:default_route',
    name: '默认巡检路线',
    scopeType: 'default_route',
    filter: { mode: 'default_route' },
    description: '预设默认巡检路线（默认路线1 / 默认路线2）',
    terms: ['默认路线', '常规路线', '默认巡检', '走一圈'],
    text: '默认巡检路线 默认路线 常规路线 默认巡检 走一圈'
  },
  {
    id: 'group:default_1',
    name: '默认路线1',
    scopeType: 'default_route',
    filter: { mode: 'default_route', route_id: 'default_1' },
    description: '默认路线1（105号楼 6个点：1-1至6-1）',
    terms: ['默认路线1', '路线1', '1号路线', '一号路线', '105号楼路线'],
    text: '默认路线1 路线1 1号路线 一号路线 105号楼路线 105号楼南侧西 105号楼南侧中 105号楼南侧东 105号楼北侧东 105号楼北侧中 105号楼北侧西'
  },
  {
    id: 'group:default_2',
    name: '默认路线2',
    scopeType: 'default_route',
    filter: { mode: 'default_route', route_id: 'default_2' },
    description: '默认路线2（106号楼北侧 + 105号楼北侧 6个点）',
    terms: ['默认路线2', '路线2', '2号路线', '二号路线'],
    text: '默认路线2 路线2 2号路线 二号路线 106号楼北侧西 106号楼北侧中 106号楼北侧东 105号楼北侧东 105号楼北侧中 105号楼北侧西'
  },
  {
    id: 'group:building_105',
    name: '105号楼',
    scopeType: 'region',
    filter: { mode: 'region', region: '105号楼' },
    description: '105号楼全部巡检点位（南侧西/中/东、北侧东/中/西）',
    terms: ['105号楼', '105楼', '105号楼全部'],
    text: '105号楼 105楼 105号楼全部点位 105号楼南侧西 105号楼南侧中 105号楼南侧东 105号楼北侧东 105号楼北侧中 105号楼北侧西'
  },
  {
    id: 'group:building_106',
    name: '106号楼',
    scopeType: 'region',
    filter: { mode: 'region', region: '106号楼' },
    description: '106号楼全部巡检点位（北侧西/中/东）',
    terms: ['106号楼', '106楼', '106号楼全部'],
    text: '106号楼 106楼 106号楼全部点位 106号楼北侧西 106号楼北侧中 106号楼北侧东'
  },
  {
    id: 'group:cafe',
    name: '咖啡厅',
    scopeType: 'region',
    filter: { mode: 'region', region: '咖啡厅' },
    description: '咖啡厅区域巡检点位（咖啡厅）',
    terms: ['咖啡厅', '咖啡店', '咖啡馆'],
    text: '咖啡厅 咖啡店 咖啡馆 咖啡厅区域'
  },
  {
    id: 'group:basketball',
    name: '篮球场',
    scopeType: 'region',
    filter: { mode: 'region', region: '篮球场' },
    description: '篮球场区域巡检点位（咖啡厅、篮球场过道）',
    terms: ['篮球场', '篮球场周边', '篮球场区域'],
    text: '篮球场 篮球场周边 篮球场区域 咖啡厅 篮球场过道'
  },
  {
    id: 'group:fountain',
    name: '喷泉',
    scopeType: 'region',
    filter: { mode: 'region', region: '喷泉' },
    description: '喷泉区域巡检点位（篮球场过道、国旗杆）',
    terms: ['喷泉', '喷泉周边', '喷泉区域'],
    text: '喷泉 喷泉周边 喷泉区域 篮球场过道 国旗杆'
  },
  {
    id: 'group:east_gate',
    name: '东门',
    scopeType: 'region',
    filter: { mode: 'region', region: '东门' },
    description: '东门区域巡检点位（东门）',
    terms: ['东门', '园区东门'],
    text: '东门 园区东门 东门出入口'
  },
  {
    id: 'group:north_gate',
    name: '北门',
    scopeType: 'region',
    filter: { mode: 'region', region: '北门' },
    description: '北门区域巡检点位（北门）',
    terms: ['北门', '园区北门'],
    text: '北门 园区北门 北门出入口'
  }
]);

export function buildPointDocs(points = []) {
  return (Array.isArray(points) ? points : []).map(point => {
    const pointId = point.point_id ?? point.id;
    const regions = Array.isArray(point.regions) && point.regions.length > 0
      ? [...new Set(point.regions.filter(r => typeof r === 'string' && r.trim()).map(r => r.trim()))]
      : [point.region ?? point.area].filter(r => typeof r === 'string' && r.trim()).map(r => r.trim());
    const region = regions.join('、');
    const aliases = Array.isArray(point.aliases) ? point.aliases.filter(Boolean) : [];
    const capabilities = Array.isArray(point.capabilities) && point.capabilities.length > 0
      ? [...new Set(point.capabilities.filter(c => typeof c === 'string' && c.trim()).map(c => c.trim()))]
      : (typeof point.detection === 'string' && point.detection.trim() ? [point.detection.trim()] : []);
    const detectionLabels = capabilities.map(code => DETECTION_LABELS[code] ?? code);
    const terms = [point.name, point.number, ...aliases, ...regions, point.type].filter(Boolean);
    const text = [
      point.name,
      point.number,
      ...aliases,
      ...regions,
      point.type,
      point.description,
      ...detectionLabels
    ].filter(Boolean).join(' ');

    return {
      id: String(pointId),
      text,
      terms,
      metadata: {
        point_id: String(pointId),
        name: point.name,
        number: point.number ?? null,
        regions,
        region: region || null,
        type: point.type ?? null,
        capabilities,
        detection: capabilities[0] ?? (point.detection || null),
        aliases,
        available_on: point.available_on ?? null,
        status: point.status ?? 'enabled'
      }
    };
  });
}

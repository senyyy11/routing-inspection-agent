const DETECTION_LABELS = Object.freeze({
  window: '开关窗检测',
  leaves: '落叶检测',
  crowd: '人员聚集检测',
  fire: '火情检测',
  smoke: '烟雾检测',
  parking: '车位占用检测'
});

export const intentSeeds = Object.freeze([
  // --- create (submit_task): 16 colloquial positive examples ---
  { id: 'create-01', intent: 'create', ruleGroup: 'route', text: '现在去咖啡店瞅一眼，看看窗户关上没。', exampleOutput: '{"intent":"submit_task","mode":"new","timing":"immediate","route":{"selectors":[{"mode":"explicit","points":[{"point":"咖啡店","detection":"window"}]}]}}' },
  { id: 'create-02', intent: 'create', ruleGroup: 'route', text: '北楼那边的窗户开着还是关着？让狗现在过去看一下。' },
  { id: 'create-03', intent: 'create', ruleGroup: 'route', text: '下午三点去转角咖啡，看看窗户是不是还开着。' },
  { id: 'create-04', intent: 'create', ruleGroup: 'route', text: '明早八点去北楼查一下有没有窗户没关，查两遍。' },
  { id: 'create-05', intent: 'create', ruleGroup: 'route', text: '马上去一号点看窗户有没有敞着，这单优先级调高。' },
  { id: 'create-06', intent: 'create', ruleGroup: 'route', text: '现在去东门看看，地上落叶多不多。' },
  { id: 'create-07', intent: 'create', ruleGroup: 'route', text: '让狗马上去南门瞧瞧，看门口是不是堆了不少树叶。' },
  { id: 'create-08', intent: 'create', ruleGroup: 'route', text: '现在先去南门看落叶，再去东门看一遍地上的叶子。' },
  { id: 'create-09', intent: 'create', ruleGroup: 'route', text: '帮我去东门看看落叶，这事不急，优先级放低。' },
  { id: 'create-10', intent: 'create', ruleGroup: 'route', text: '现在去停车区转一圈，看看还有没有空位。', note: '车位占用检测属于未支持检测项，需识别意图为 create 后在业务校验中拦截' },
  { id: 'create-11', intent: 'create', ruleGroup: 'route', text: '帮我去放车的地方看下车位是不是停满了。' },
  { id: 'create-12', intent: 'create', ruleGroup: 'route', text: '现在去仓库看看有没有起火或者明火。' },
  { id: 'create-13', intent: 'create', ruleGroup: 'route', text: '让狗马上到四号点看一下有没有火苗，这单优先级设高。' },
  { id: 'create-14', intent: 'create', ruleGroup: 'route', text: '现在去连廊瞧瞧，看那边有没有冒烟或者烧焦味。' },
  { id: 'create-15', intent: 'create', ruleGroup: 'route', text: '去广场看下有没有人聚在一起，人多不多。' },
  { id: 'create-16', intent: 'create', ruleGroup: 'route', text: '喝咖啡那块现在派狗过去巡一圈。' },

  // --- create_schedule: 10 colloquial examples ---
  { id: 'sched-create-01', intent: 'create_schedule', ruleGroup: 'schedule', text: '每天早上八点去转角咖啡查开关窗。', exampleOutput: '{"intent":"create_schedule","mode":"new","recurrence":{"cron":"0 8 * * *"},"route":{"selectors":[{"mode":"explicit","points":[{"point":"转角咖啡","detection":"window"}]}]}}' },
  { id: 'sched-create-02', intent: 'create_schedule', ruleGroup: 'schedule', text: '帮我建一个定时巡检任务，工作日每天下午三点巡检东区。' },
  { id: 'sched-create-03', intent: 'create_schedule', ruleGroup: 'schedule', text: '每周一到周五晚上九点自动去仓库查火情。' },
  { id: 'sched-create-04', intent: 'create_schedule', ruleGroup: 'schedule', text: '以后每天中午十二点让狗去连廊看有没有烟雾。' },
  { id: 'sched-create-05', intent: 'create_schedule', ruleGroup: 'schedule', text: '设一个每日定时计划，早上七点半巡一遍默认路线。' },
  { id: 'sched-create-06', intent: 'create_schedule', ruleGroup: 'schedule', text: '每逢周六周日上午十点去广场查人员聚集。' },
  { id: 'sched-create-07', intent: 'create_schedule', ruleGroup: 'schedule', text: '从明天开始每天傍晚六点去南门和东门查落叶。' },
  { id: 'sched-create-08', intent: 'create_schedule', ruleGroup: 'schedule', text: '创建一个定期巡检规则，每晚十点去北楼检查窗户。' },
  { id: 'sched-create-09', intent: 'create_schedule', ruleGroup: 'schedule', text: '安排个长期定时任务，每天上午九点去停车区查火情。' },
  { id: 'sched-create-10', intent: 'create_schedule', ruleGroup: 'schedule', text: '每周三下午四点固定派二号狗去西区巡检一次。' },

  // --- update_schedule: 8 colloquial examples ---
  { id: 'sched-update-01', intent: 'update_schedule', ruleGroup: 'schedule', text: '把每天早上的定时巡检时间改成九点半。' },
  { id: 'sched-update-02', intent: 'update_schedule', ruleGroup: 'schedule', text: '修改一下刚才那个定时任务，顺便加上南门。' },
  { id: 'sched-update-03', intent: 'update_schedule', ruleGroup: 'schedule', text: '把东区每日巡检规则的优先级调成高。' },
  { id: 'sched-update-04', intent: 'update_schedule', ruleGroup: 'schedule', text: '暂停每周一到周五的定时巡检计划。' },
  { id: 'sched-update-05', intent: 'update_schedule', ruleGroup: 'schedule', text: '恢复之前暂停的仓库定时火情巡检。' },
  { id: 'sched-update-06', intent: 'update_schedule', ruleGroup: 'schedule', text: '删掉每天晚上十点去北楼的定时规则。' },
  { id: 'sched-update-07', intent: 'update_schedule', ruleGroup: 'schedule', text: '定时任务的截止日期延后到月底吧。' },
  { id: 'sched-update-08', intent: 'update_schedule', ruleGroup: 'schedule', text: '调整一下那个周期巡检，把连廊去掉。' },

  // --- query (including negative & compound counter-examples): 16 examples ---
  { id: 'query-01', intent: 'query', ruleGroup: 'query', text: '这台机器狗现在空着吗？', exampleOutput: '{"intent":"query","queries":[{"subject":"device","ref":{"kind":"none"},"attributes":["status"]}]}' },
  { id: 'query-02', intent: 'query', ruleGroup: 'query', text: '狗现在在充电，还是已经能出去巡了？' },
  { id: 'query-03', intent: 'query', ruleGroup: 'query', text: '一号狗现在电量还有多少？' },
  { id: 'query-04', intent: 'query', ruleGroup: 'query', text: '刚才那单查窗户的，查到哪儿了？' },
  { id: 'query-05', intent: 'query', ruleGroup: 'query', text: '南门那单查落叶的做完了吗？' },
  { id: 'query-06', intent: 'query', ruleGroup: 'query', text: '仓库这趟查火情的，有没有报过警？' },
  { id: 'query-07', intent: 'query', ruleGroup: 'query', text: '帮我翻一下这次查连廊冒烟的报警记录。' },
  { id: 'query-08', intent: 'query', ruleGroup: 'query', text: '这趟去东门查落叶，有没有出过告警？' },
  { id: 'query-09', intent: 'query', ruleGroup: 'query', text: '把刚才巡检拍的抓拍图片发来看看。' },
  { id: 'query-10', intent: 'query', ruleGroup: 'query', text: '现在配置了哪些巡检点位和定时任务？' },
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
  { id: 'cancel-05', intent: 'cancel', ruleGroup: 'query', text: '终止排队中的连廊烟雾巡检。' },
  { id: 'cancel-06', intent: 'cancel', ruleGroup: 'query', text: '让机器狗停止当前巡检任务。' },
  { id: 'cancel-07', intent: 'cancel', ruleGroup: 'query', text: '把预约去北楼的那单取消掉。' },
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
    id: 'detection:crowd',
    code: 'crowd',
    name: '人员聚集',
    supported: true,
    synonyms: ['人员聚集', '人群', '聚在一起', '人多', '扎堆', '拥挤', '聚众', '很多人'],
    terms: ['人员聚集', '人群', '聚在一起', '人多', 'crowd'],
    text: '人员聚集检测 crowd 人员聚集 人群 有没有人聚在一起 人多不多 扎堆 拥挤 聚众 很多人'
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
    id: 'detection:smoke',
    code: 'smoke',
    name: '烟雾',
    supported: true,
    synonyms: ['烟雾', '冒烟', '浓烟', '起烟', '烟味', '烧焦味', '焦味', '有烟'],
    terms: ['烟雾', '冒烟', '浓烟', '烧焦味', 'smoke'],
    text: '烟雾检测 smoke 烟雾 冒烟 浓烟 起烟 烟味 烧焦味 焦味 有没有冒烟 是不是有烟'
  },
  {
    id: 'detection:parking',
    code: 'parking',
    name: '车位占用检测',
    supported: false,
    synonyms: ['车位占用', '空位', '空车位', '车位', '停满', '地方停车', '有没有车位'],
    terms: ['车位占用检测', '空车位', '空位', '车位', '停满', 'parking'],
    text: '车位占用检测 parking 空位 空车位 车位是不是停满了 哪些车位被占着 还有没有地方停车'
  }
]);

export const routeGroupSeeds = Object.freeze([
  {
    id: 'group:default_route',
    name: '默认巡检路线',
    scopeType: 'default_route',
    filter: { mode: 'default_route' },
    description: '按预设默认路线巡检全部启用点位',
    terms: ['默认路线', '全区巡检', '全部点位', '常规路线', '走一圈'],
    text: '默认巡检路线 默认路线 常规路线 全部点位 全区巡检 整个园区走一圈'
  },
  {
    id: 'group:east_area',
    name: '东区点位组',
    scopeType: 'region',
    filter: { mode: 'region', region: '东区' },
    description: '东区全部巡检点位（转角咖啡、东门、连廊）',
    terms: ['东区', '东边区域', '东侧点位'],
    text: '东区点位组 东区 东边区域 转角咖啡 东门 连廊 东区全部点位'
  },
  {
    id: 'group:west_area',
    name: '西区点位组',
    scopeType: 'region',
    filter: { mode: 'region', region: '西区' },
    description: '西区全部巡检点位（广场、仓库及周边）',
    terms: ['西区', '仓库周围', '仓库周边', '西边区域'],
    text: '西区点位组 西区 沿着仓库周围走一圈 仓库周边 广场 仓库 西区全部点位'
  },
  {
    id: 'group:south_area',
    name: '南区点位组',
    scopeType: 'region',
    filter: { mode: 'region', region: '南区' },
    description: '南区全部巡检点位（南门、停车区）',
    terms: ['南区', '南边区域', '南侧点位'],
    text: '南区点位组 南区 南边区域 南门 停车区 放车区域 南区全部点位'
  },
  {
    id: 'group:north_area',
    name: '北区点位组',
    scopeType: 'region',
    filter: { mode: 'region', region: '北区' },
    description: '北区全部巡检点位（北楼）',
    terms: ['北区', '北边区域', '北侧楼宇'],
    text: '北区点位组 北区 北边区域 北楼 北侧楼宇'
  },
  {
    id: 'group:entrances',
    name: '园区出入口组',
    scopeType: 'type',
    filter: { mode: 'filter', type: '出入口' },
    description: '园区所有出入口点位（东门、南门）',
    terms: ['出入口', '所有大门', '各个门口', '东门南门'],
    text: '园区出入口组 出入口 所有大门 各个门口 门口巡检 东门 南门'
  }
]);

export function buildPointDocs(points = []) {
  return (Array.isArray(points) ? points : []).map(point => {
    const pointId = point.point_id ?? point.id;
    const region = point.region ?? point.area ?? '';
    const aliases = Array.isArray(point.aliases) ? point.aliases.filter(Boolean) : [];
    const detectionLabel = point.detection ? (DETECTION_LABELS[point.detection] ?? point.detection) : '';
    const terms = [point.name, point.number, ...aliases, point.type].filter(Boolean);
    const text = [
      point.name,
      point.number,
      ...aliases,
      region,
      point.type,
      point.description,
      detectionLabel
    ].filter(Boolean).join(' ');

    return {
      id: String(pointId),
      text,
      terms,
      metadata: {
        point_id: String(pointId),
        name: point.name,
        number: point.number ?? null,
        region: region || null,
        type: point.type ?? null,
        detection: point.detection ?? null,
        aliases,
        available_on: point.available_on ?? null,
        status: point.status ?? 'enabled'
      }
    };
  });
}

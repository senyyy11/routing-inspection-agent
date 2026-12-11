const DETECTION_LABELS = Object.freeze({
  window: '窗户检测',
  leaves: '落叶检测',
  parking: '车位检测',
  fire: '火情检测'
});

export const intentSeeds = Object.freeze([
  // --- create (submit_task): 16 colloquial positive examples ---
  { id: 'create-01', intent: 'create', ruleGroup: 'route', text: '现在去巡检点001-窗户瞅一眼，看看窗户关上没。', exampleOutput: '{"intent":"submit_task","mode":"new","timing":"immediate","detections":["window"],"route":{"selectors":[{"mode":"explicit","points":["巡检点001-窗户"]}]}}' },
  { id: 'create-02', intent: 'create', ruleGroup: 'route', text: '巡检点002-窗户那边的窗户开着还是关着？让狗现在过去看一下。' },
  { id: 'create-03', intent: 'create', ruleGroup: 'route', text: '下午三点去巡检点004-窗户查一下窗户。' },
  { id: 'create-04', intent: 'create', ruleGroup: 'route', text: '明早八点去巡检点005-窗户查一下有没有窗户没关，查两遍。' },
  { id: 'create-05', intent: 'create', ruleGroup: 'route', text: '马上去巡检点006-窗户看窗户有没有敞着，这单优先级调高。' },
  { id: 'create-06', intent: 'create', ruleGroup: 'route', text: '现在去巡检点001-落叶看看，地上落叶多不多。' },
  { id: 'create-07', intent: 'create', ruleGroup: 'route', text: '让狗马上去巡检点002-落叶瞧瞧，看地上是不是堆了不少树叶。' },
  { id: 'create-08', intent: 'create', ruleGroup: 'route', text: '现在去巡检点001-落叶和巡检点002-落叶查一遍落叶。' },
  { id: 'create-09', intent: 'create', ruleGroup: 'route', text: '帮我去巡检点001-落叶看看枯叶，这事不急，优先级放低。' },
  { id: 'create-10', intent: 'create', ruleGroup: 'route', text: '现在去巡检点001-车位看下车位占用情况。' },
  { id: 'create-11', intent: 'create', ruleGroup: 'route', text: '帮我去巡检点002-车位和巡检点003-车位做车位检测。' },
  { id: 'create-12', intent: 'create', ruleGroup: 'route', text: '现在去001起点看看有没有起火或者明火。' },
  { id: 'create-13', intent: 'create', ruleGroup: 'route', text: '让狗马上按默认路线巡检一圈，这单优先级设高。' },
  { id: 'create-14', intent: 'create', ruleGroup: 'route', text: '按默认路线只查窗户，现在出发。' },
  { id: 'create-15', intent: 'create', ruleGroup: 'route', text: '去默认区域1巡检一圈，顺便查一下车位。' },
  { id: 'create-16', intent: 'create', ruleGroup: 'route', text: '巡检点003-窗户现在派狗过去巡一圈。' },

  // --- create_schedule: 10 colloquial examples ---
  { id: 'sched-create-01', intent: 'create_schedule', ruleGroup: 'schedule', text: '每天早上八点去巡检点001-窗户查窗户。', exampleOutput: '{"intent":"create_schedule","mode":"new","recurrence":{"cron":"0 8 * * *"},"detections":["window"],"route":{"selectors":[{"mode":"explicit","points":["巡检点001-窗户"]}]}}' },
  { id: 'sched-create-02', intent: 'create_schedule', ruleGroup: 'schedule', text: '帮我建一个定时巡检任务，工作日每天下午三点巡检默认区域1查窗户。' },
  { id: 'sched-create-03', intent: 'create_schedule', ruleGroup: 'schedule', text: '每周一到周五晚上九点自动去001起点查火情。' },
  { id: 'sched-create-04', intent: 'create_schedule', ruleGroup: 'schedule', text: '以后每天中午十二点让狗去巡检点001-落叶和巡检点002-落叶看落叶。' },
  { id: 'sched-create-05', intent: 'create_schedule', ruleGroup: 'schedule', text: '设一个每日定时计划，早上七点半走默认路线。' },
  { id: 'sched-create-06', intent: 'create_schedule', ruleGroup: 'schedule', text: '每逢周六周日上午十点去巡检点001-车位做车位检测。' },
  { id: 'sched-create-07', intent: 'create_schedule', ruleGroup: 'schedule', text: '从明天开始每天傍晚六点去巡检点001-落叶查落叶。' },
  { id: 'sched-create-08', intent: 'create_schedule', ruleGroup: 'schedule', text: '创建一个定期巡检规则，每晚十点去巡检点004-窗户检查窗户。' },
  { id: 'sched-create-09', intent: 'create_schedule', ruleGroup: 'schedule', text: '安排个长期定时任务，每天上午九点按默认路线只查窗户。' },
  { id: 'sched-create-10', intent: 'create_schedule', ruleGroup: 'schedule', text: '每周三下午四点固定派二号狗去巡检点003-车位巡检一次。' },

  // --- update_schedule: 8 colloquial examples ---
  { id: 'sched-update-01', intent: 'update_schedule', ruleGroup: 'schedule', text: '把每天早上的定时巡检时间改成九点半。' },
  { id: 'sched-update-02', intent: 'update_schedule', ruleGroup: 'schedule', text: '修改一下刚才那个定时任务，顺便加上巡检点003-车位。' },
  { id: 'sched-update-03', intent: 'update_schedule', ruleGroup: 'schedule', text: '把默认区域1每日巡检规则的优先级调成高。' },
  { id: 'sched-update-04', intent: 'update_schedule', ruleGroup: 'schedule', text: '暂停每周一到周五的定时巡检计划。' },
  { id: 'sched-update-05', intent: 'update_schedule', ruleGroup: 'schedule', text: '恢复之前暂停的默认路线定时巡检。' },
  { id: 'sched-update-06', intent: 'update_schedule', ruleGroup: 'schedule', text: '删掉每天晚上十点去巡检点004-窗户的定时规则。' },
  { id: 'sched-update-07', intent: 'update_schedule', ruleGroup: 'schedule', text: '定时任务的截止日期延后到月底吧。' },
  { id: 'sched-update-08', intent: 'update_schedule', ruleGroup: 'schedule', text: '调整一下那个周期巡检，把002途径点去掉。' },

  // --- query (including negative & compound counter-examples): 18 examples ---
  { id: 'query-01', intent: 'query', ruleGroup: 'query', text: '这台机器狗现在空着吗？', exampleOutput: '{"intent":"query","queries":[{"subject":"device","ref":{"kind":"none"},"attributes":["status"]}]}' },
  { id: 'query-02', intent: 'query', ruleGroup: 'query', text: '狗现在在充电，还是已经能出去巡了？' },
  { id: 'query-03', intent: 'query', ruleGroup: 'query', text: '一号狗现在电量还有多少？' },
  { id: 'query-04', intent: 'query', ruleGroup: 'query', text: '刚才那单查窗户的，查到哪儿了？' },
  { id: 'query-05', intent: 'query', ruleGroup: 'query', text: '巡检点001-落叶那单查落叶的做完了吗？' },
  { id: 'query-06', intent: 'query', ruleGroup: 'query', text: '默认区域1这趟查窗户的，有没有报过警？' },
  { id: 'query-07', intent: 'query', ruleGroup: 'query', text: '帮我翻一下这次去巡检点001-车位巡检的报警记录。' },
  { id: 'query-08', intent: 'query', ruleGroup: 'query', text: '这趟去巡检点002-落叶查落叶，有没有出过告警？' },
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
  { id: 'cancel-05', intent: 'cancel', ruleGroup: 'query', text: '终止排队中的巡检点001-车位巡检。' },
  { id: 'cancel-06', intent: 'cancel', ruleGroup: 'query', text: '让机器狗停止当前巡检任务。' },
  { id: 'cancel-07', intent: 'cancel', ruleGroup: 'query', text: '把预约去巡检点004-窗户的那单取消掉。' },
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

const DETECTION_SYNONYMS = Object.freeze({
  window: Object.freeze({
    name: '窗户检测',
    synonyms: ['窗户检测', '开关窗', '窗户', '窗子', '关窗', '开窗', '窗户关了没', '窗户有没有敞着', '窗关严了没'],
    terms: ['窗户检测', '开关窗', '窗户', '关窗', '开窗', 'window']
  }),
  leaves: Object.freeze({
    name: '落叶检测',
    synonyms: ['落叶检测', '落叶', '枯叶', '枯叶检测', '树叶', '叶子', '地上落叶', '堆了不少树叶', '掉叶子'],
    terms: ['落叶检测', '落叶', '枯叶', '树叶', '叶子', 'leaves']
  }),
  parking: Object.freeze({
    name: '车位检测',
    synonyms: ['车位检测', '车位', '停车位', '空车位', '车位占用', '车位停满没'],
    terms: ['车位检测', '车位', '停车位', 'parking']
  }),
  fire: Object.freeze({
    name: '火情检测',
    synonyms: ['火情检测', '火情', '起火', '明火', '火苗', '着火', '火灾', '失火', '火源', '有没有起火的迹象'],
    terms: ['火情检测', '火情', '起火', '明火', '火苗', '着火', 'fire']
  })
});

function dedupeStrings(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function pointRegionsOf(point) {
  if (!point || typeof point !== 'object') return [];
  if (Array.isArray(point.regions) && point.regions.length > 0) {
    return dedupeStrings(point.regions);
  }
  return dedupeStrings([point.region ?? point.area]);
}

export function buildDetectionDocs(catalog = {}) {
  const entries = [];
  const rawCatalog = catalog?.detectionCatalog;
  if (rawCatalog && typeof rawCatalog === 'object' && Object.keys(rawCatalog).length > 0) {
    for (const [key, item] of Object.entries(rawCatalog)) {
      const code = String(item?.code ?? key).trim();
      if (!code) continue;
      const preset = DETECTION_SYNONYMS[code];
      const name = String(item?.name ?? preset?.name ?? code).trim();
      const supported = item?.enabled !== false;
      const synonyms = dedupeStrings([name, ...(preset?.synonyms ?? []), ...(Array.isArray(item?.synonyms) ? item.synonyms : [])]);
      const terms = dedupeStrings([name, `${name}检测`, code, ...(preset?.terms ?? []), ...(Array.isArray(item?.terms) ? item.terms : [])]);
      entries.push({
        id: `detection:${code}`,
        text: dedupeStrings([`${name}检测`, code, ...synonyms, ...terms]).join(' '),
        terms,
        metadata: {
          code,
          name,
          supported,
          scope: item?.scope ?? null,
          defaultOn: Boolean(item?.defaultOn),
          synonyms
        }
      });
    }
    return entries;
  }

  const rawDetections = catalog?.detections;
  if (rawDetections && typeof rawDetections === 'object' && Object.keys(rawDetections).length > 0) {
    for (const [code, label] of Object.entries(rawDetections)) {
      const preset = DETECTION_SYNONYMS[code];
      const name = String(label ?? preset?.name ?? code).trim();
      const synonyms = dedupeStrings([name, ...(preset?.synonyms ?? [])]);
      const terms = dedupeStrings([name, `${name}检测`, code, ...(preset?.terms ?? [])]);
      entries.push({
        id: `detection:${code}`,
        text: dedupeStrings([`${name}检测`, code, ...synonyms, ...terms]).join(' '),
        terms,
        metadata: {
          code,
          name,
          supported: true,
          scope: null,
          defaultOn: false,
          synonyms
        }
      });
    }
  }
  return entries;
}

export function buildRouteGroupDocs(catalog = {}) {
  const docs = [];
  const points = (Array.isArray(catalog?.points) ? catalog.points : []).filter(p => p && p.status !== 'disabled');
  const pointById = new Map(points.map(p => [String(p.point_id ?? p.id), p]));

  const defaultRoutes = Array.isArray(catalog?.defaultRoutes) && catalog.defaultRoutes.length > 0
    ? catalog.defaultRoutes
    : (Array.isArray(catalog?.defaultRoute) && catalog.defaultRoute.length > 0
      ? [{ id: 'default_1', name: '默认路线', aliases: ['默认路线'], points: catalog.defaultRoute }]
      : []);

  if (defaultRoutes.length > 0) {
    const routeNames = dedupeStrings(defaultRoutes.map(r => r?.name));
    const generalTerms = dedupeStrings(['默认路线', '常规路线', '默认巡检', '走一圈', ...routeNames]);
    docs.push({
      id: 'group:default_route',
      text: dedupeStrings(['默认巡检路线', ...generalTerms]).join(' '),
      terms: generalTerms,
      metadata: {
        name: '默认巡检路线',
        scopeType: 'default_route',
        filter: { mode: 'default_route' },
        description: routeNames.length > 1
          ? `预设默认巡检路线（${routeNames.join(' / ')}）`
          : '预设默认巡检路线'
      }
    });

    for (const route of defaultRoutes) {
      if (!route || typeof route !== 'object') continue;
      const routeId = String(route.id ?? route.name ?? '').trim();
      const routeName = String(route.name ?? routeId).trim();
      if (!routeId || !routeName) continue;
      const aliases = dedupeStrings(Array.isArray(route.aliases) ? route.aliases : []);
      const routePointIds = Array.isArray(route.points) ? route.points : [];
      const routePointNames = dedupeStrings(
        routePointIds.map(id => pointById.get(String(id))?.name)
      );
      const terms = dedupeStrings([routeName, ...aliases]);
      docs.push({
        id: `group:${routeId}`,
        text: dedupeStrings([routeName, ...aliases, ...routePointNames]).join(' '),
        terms,
        metadata: {
          name: routeName,
          scopeType: 'default_route',
          filter: { mode: 'default_route', route_id: routeId },
          description: `${routeName}（共 ${routePointIds.length} 个点位）`
        }
      });
    }
  }

  const regionToPointNames = new Map();
  for (const point of points) {
    for (const region of pointRegionsOf(point)) {
      if (!regionToPointNames.has(region)) regionToPointNames.set(region, []);
      if (point.name) regionToPointNames.get(region).push(point.name);
    }
  }

  for (const [region, names] of regionToPointNames.entries()) {
    const uniqueNames = dedupeStrings(names);
    const terms = dedupeStrings([region, `${region}区域`, `${region}周边`, `${region}全部`]);
    docs.push({
      id: `group:region:${region}`,
      text: dedupeStrings([...terms, ...uniqueNames]).join(' '),
      terms,
      metadata: {
        name: region,
        scopeType: 'region',
        filter: { mode: 'region', region },
        description: `${region}区域巡检点位（${uniqueNames.join('、')}）`
      }
    });
  }

  return docs;
}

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

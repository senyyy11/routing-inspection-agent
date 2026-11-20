import { validateDeviceScope } from '../core/device-scope.js';
import { pointLabel, validFilters, validRoute } from '../core/route-selector.js';
import { queryCatalog, queryHelp, validateQueries } from '../core/readonly-query.js';
import { priorities } from '../core/inspection-skill.js';
import { editMentions, validRouteEdit } from '../core/route-editor.js';

const intents = ['create', 'create_schedule', 'update_schedule', 'list_schedules', 'get_schedule', 'list_runs',
  'status', 'alarms', 'cancel', 'device_status', 'device_battery', 'device_alarms', 'current_task', 'images', 'model_info', 'hold', 'clarify', 'recall', 'chat', 'unknown', 'resolve_location', 'list_locations'];
const actionIntents = ['create', 'create_schedule', 'update_schedule'];

export class ModelError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ModelError';
    this.code = code;
  }
}

function rejectedRequest(status) {
  const hints = {
    400: '请检查模型 ID 和 JSON 输出模式是否受支持。',
    401: '请检查启动进程是否读取到有效的 API Key。',
    402: '请检查账户余额和 API Key 的额度。',
    403: '请检查 API Key 和模型的访问权限。',
    404: '请检查模型 ID 和模型 API 基础地址。',
    408: '模型服务处理超时。',
    429: '模型服务限流，请稍后再试。',
    502: '模型上游服务异常，请稍后再试。',
    503: '当前模型没有可用服务商，请稍后再试。'
  };
  return new ModelError(`MODEL_HTTP_${status}`, `模型服务返回 HTTP ${status}。${hints[status] ?? '请检查模型服务状态。'}`);
}

function validate(input) {
  if (input?.intent === 'query') {
    const queries = validateQueries(input.queries);
    if (!queries || Object.keys(input).some(key => !['intent', 'queries'].includes(key))) throw new ModelError('MODEL_QUERY', queryHelp);
    return { intent: 'query', queries };
  }
  if (input?.intent === 'submit_task') input = { ...input, intent: 'create' };
  if (input?.intent === 'schedule') input = { ...input, intent: input.scheduleId ? 'update_schedule' : 'create_schedule' };
  if (!input || !intents.includes(input.intent)) throw new Error('无法识别操作类型。');
  if (input.intent === 'clarify') {
    if (!['task', 'query', 'schedule', 'unknown'].includes(input.about)
      || !['missing_slot', 'ambiguous_ref', 'ambiguous_intent', 'unsupported'].includes(input.reason)) {
      throw new ModelError('MODEL_CLARIFY', 'clarify 必须带 about(task/query/schedule/unknown) 与 reason(missing_slot/ambiguous_ref/ambiguous_intent/unsupported)。动作缺参请使用 submit_task 并填写已知字段。');
    }
    const result = { intent: 'clarify', about: input.about, reason: input.reason };
    if (input.slot != null) {
      if (typeof input.slot !== 'string' || !input.slot.trim() || input.slot.length > 100) throw new Error('澄清槽位无效。');
      result.slot = input.slot;
    }
    if (Object.hasOwn(input, 'known_slots')) {
      if (!input.known_slots || typeof input.known_slots !== 'object' || Array.isArray(input.known_slots)) throw new Error('known_slots 必须是对象。');
      const { intent, ...slots } = validate({ ...input.known_slots, intent: input.about === 'schedule' ? 'create_schedule' : 'create' });
      result.known_slots = slots;
    }
    if (input.mode != null) {
      if (!['new', 'update'].includes(input.mode)) throw new Error('mode 必须是 new 或 update。');
      result.mode = input.mode;
    }
    return result;
  }
  if (actionIntents.includes(input.intent) && input.params != null) {
    if (typeof input.params !== 'object' || Array.isArray(input.params)) throw new Error('params 必须是对象。');
    input = { ...input.params, ...input };
  }
  if (actionIntents.includes(input.intent) && input.execute_at != null) {
    if (typeof input.execute_at !== 'string' || !input.execute_at.trim() || input.execute_at.length > 100) throw new Error('execute_at 格式无效。');
    input = input.execute_at === 'immediate' ? { ...input, timing: 'immediate' }
      : { ...input, timing: 'scheduled', startAt: input.execute_at };
  }
  const result = { intent: input.intent };
  if (Object.hasOwn(input, 'change_request')) {
    const request = input.change_request;
    const slotFields = {
      route: ['route', 'route_edit', 'points'],
      execute_at: ['execute_at', 'timing', 'startAt'],
      target_device: ['target_device', 'device'],
      priority: ['priority']
    };
    if (!actionIntents.includes(input.intent) || input.mode !== 'update' || !request || typeof request !== 'object'
      || Array.isArray(request) || Object.keys(request).length !== 1 || !slotFields[request.slot]
      || slotFields[request.slot].some(field => Object.hasOwn(input, field)) || input.cancel_change === true) {
      throw new ModelError('MODEL_CHANGE_REQUEST', 'change_request 要求 mode:update、有效 slot，并与同槽位的新值以及 cancel_change 互斥。');
    }
    result.change_request = { slot: request.slot };
  }
  if (Object.hasOwn(input, 'cancel_change')) {
    if (!actionIntents.includes(input.intent) || input.mode !== 'update' || input.cancel_change !== true) {
      throw new ModelError('MODEL_CANCEL_CHANGE', 'cancel_change 必须是 mode:update 下的 true。');
    }
    result.cancel_change = true;
  }
  if (Object.hasOwn(input, 'route_edit')) {
    if (!actionIntents.includes(input.intent) || input.mode !== 'update' || Object.hasOwn(input, 'route')
      || Object.hasOwn(input, 'points') || !validRouteEdit(input.route_edit)) {
      throw new ModelError('MODEL_ROUTE_EDIT', '局部编辑使用 mode:update 和 route_edit 操作数组，不能同时提供 route。');
    }
    result.route_edit = input.route_edit;
  }
  if (actionIntents.includes(input.intent)) {
    if (input.mode != null) {
      if (!['new', 'update'].includes(input.mode)) throw new Error('mode 必须是 new 或 update。');
      result.mode = input.mode;
    }
    if (input.skill != null) {
      if (typeof input.skill !== 'string' || !input.skill.trim() || input.skill.length > 100) throw new Error('skill 格式无效。');
      result.skill = input.skill;
    }
    if (input.target_device != null) {
      const target = input.target_device;
      if (!target || typeof target !== 'object' || Array.isArray(target) || Object.keys(target).length !== 1
        || !(target.ref === 'focus' || (typeof target.name === 'string' && target.name.trim() && target.name.length <= 100))) {
        throw new Error('target_device 必须是 {name:设备名} 或 {ref:"focus"}。');
      }
      result.target_device = target.ref ? { ref: 'focus' } : { name: target.name.trim() };
    }
  }
  const choices = { timing: ['immediate', 'scheduled'], priority: priorities, target: ['bound', 'current', 'ambiguous'] };
  if (['create', 'create_schedule', 'update_schedule'].includes(input.intent)) {
    if (Object.hasOwn(input, 'area') || Object.hasOwn(input, 'points') || (Object.hasOwn(input, 'route') && !validRoute(input.route))) {
      throw new ModelError('MODEL_ROUTE', '我没理解这次要选哪些巡检点位。请重新说明区域、路线或点位。本次修改未生效。');
    }
    if (input.route) result.route = input.route;
  }
  for (const [field, values] of Object.entries(choices)) {
    if (input[field] == null) continue;
    if (!values.includes(input[field])) throw new Error(`无法识别参数 ${field}。`);
    result[field] = input[field];
  }
  for (const field of ['count', 'limit']) {
    if (input[field] == null) continue;
    if (!Number.isSafeInteger(input[field]) || input[field] < 1) throw new Error('次数和图片数量须为正整数。');
    result[field] = input[field];
  }
  if (input.device != null) {
    const device = validateDeviceScope(input.device);
    if (!device) throw new ModelError('MODEL_DEVICE_SCOPE', '请说明要操作哪台设备，或要查看哪些设备。');
    result.device = device;
  }
  for (const field of ['area', 'startAt', 'detection', 'question', 'query', 'sourceField', 'targetTaskId', 'scheduleDay', 'scheduleId']) {
    if (input[field] == null) continue;
    if (typeof input[field] !== 'string' || input[field].length > 100) throw new Error('区域或执行时间格式无效。');
    result[field] = input[field];
  }
  if (input.intent === 'resolve_location') {
    if (!Array.isArray(input.queries) || !input.queries.length || input.queries.length > 10
      || input.queries.some(query => typeof query !== 'string' || !query.trim() || query.length > 100)) throw new Error('地点描述无效。');
    result.queries = input.queries;
  }
  if (input.intent === 'list_locations' && Object.hasOwn(input, 'filters')) {
    if (!validFilters(input.filters)) throw new ModelError('MODEL_LOCATION_FILTER', '请重新说明要查询的区域或检测类型。');
    result.filters = input.filters;
  }
  if (input.intent === 'create' && Object.hasOwn(input, 'recurrence')) {
    if (input.recurrence !== 'daily' && input.recurrence !== null) throw new Error('重复规则无效。');
    result.recurrence = input.recurrence;
  }
  if (input.intent === 'recall' && !result.query?.trim() && !result.sourceField?.trim()) throw new Error('缺少历史查找条件。');
  if (['create_schedule', 'update_schedule'].includes(input.intent) && input.recurrence
    && typeof input.recurrence === 'object' && !Array.isArray(input.recurrence)) {
    result.recurrence = Object.fromEntries(['cron', 'timeZone', 'startsOn', 'endsOn']
      .filter(key => Object.hasOwn(input.recurrence, key))
      .map(key => [key, input.recurrence[key]]));
  }
  const fields = {
    create: ['route', 'timing', 'startAt', 'count', 'priority', 'device', 'detection', 'recurrence', 'target_device', 'mode', 'skill'],
    create_schedule: ['route', 'count', 'priority', 'device', 'detection', 'recurrence', 'target_device', 'mode', 'skill', 'timing', 'startAt'],
    update_schedule: ['scheduleId', 'route', 'count', 'priority', 'device', 'detection', 'recurrence', 'target_device', 'mode', 'skill', 'timing', 'startAt'],
    list_schedules: ['scheduleDay'], get_schedule: ['scheduleId'], list_runs: ['scheduleId'],
    cancel: ['target', 'device', 'targetTaskId'], clarify: ['question', 'reason'], recall: ['query', 'sourceField'],
    images: ['limit', 'device', 'targetTaskId'], device_status: ['device'], device_battery: ['device'], device_alarms: ['device'], current_task: ['device'],
    status: ['device', 'targetTaskId'], alarms: ['device', 'targetTaskId'],
    resolve_location: ['device', 'area', 'queries'], list_locations: ['device', 'area', 'filters']
  };
  return Object.fromEntries(Object.entries(result).filter(([key]) => ['intent', 'route_edit', 'change_request', 'cancel_change'].includes(key) || fields[input.intent]?.includes(key)));
}


const instructions = [
  '只输出一个 JSON 对象。你只理解语言、提议下一步或回复聊天，无法授权、确认或执行设备操作。',
  '关于本系统配置、任务、设备、点位、定时规则和技能的事实一律用 intent:"query"，禁止用 chat 或 unknown 自由作答。queries 最多三项，每项 {subject,ref:{kind,value?},attributes,device_scope?,filters?}。ref.kind 为 none、current、last、named；对象不明用 none，named 用用户原话，不猜 ID。多个合理解释分别输出，查不到的属性仍按原对象输出。device_scope 仅用于设备/任务，可为 {scope:"bound"|"all"|"named",names?:[名称]}。点位可带 filters.area 或 filters.detection。',
  '可查对象和属性：' + queryCatalog,
  '询问助手使用的模型、版本、厂商或底层时，查 assistant.model；询问助手能做什么、有什么功能或怎么用时，查 capability.skills。复合问句逐项按用户顺序输出，最多三项。例：“你是什么模型，你可以做什么”或“What model are you and what can you do?” → {"intent":"query","queries":[{"subject":"assistant","attributes":["model"]},{"subject":"capability","attributes":["skills"]}]}。模型与能力都是系统事实，不能用 chat 自述。',
  'task / current 指设备正在执行的任务，无论由谁下发。用这个查询回答“当前任务的优先级”，不询问是会话任务还是设备任务。用设备名明确指向某台设备时才输出 named；代词“它”省略 device_scope，由后端沿用只读焦点。查询澄清输出 intent:clarify、about:query、reason:ambiguous_ref 或 missing_slot，可带 slot，不输出 question 或系统事实。',
  '例：“默认路线的任务优先级是什么”查 route_config / default_priority；“任务中有没有默认路线”同时查 task / current / route 和 route_config / points；“上一个任务的优先级”查 task / last / priority；“查任务状态”没有指代时查 task / none / status；“机器狗正在执行什么”查 device / current_task。',
  'intent: submit_task(新建单次提议或补参), create_schedule, update_schedule, list_schedules, get_schedule, list_runs, status(会话任务进度), alarms(具体任务告警), images, cancel(提议取消), device_status(设备清单及实时状态), device_battery(电量), device_alarms(设备告警), current_task(设备正在执行的任务), model_info, hold(明确暂缓或否定操作), clarify, recall, chat(普通聊天或咨询), unknown(无法判断意图)。',
  '理解否定、假设和引用。如果用户只查询并要求不要打断，输出查询意图。意图冲突或无法唯一确定时，用 unknown；clarify 必须带 about(task/query/schedule/unknown) 和 reason(missing_slot/ambiguous_ref/ambiguous_intent/unsupported)，可带 slot、mode、known_slots，绝不提供 question。任务已知信息放入 known_slots。',
  'submit_task 允许不完整，只输出本轮明确提供的变化，不要用 clarify 代替缺参。新建时 mode:new，补充或修改当前 taskDraft 时 mode:update。可含 target_device:{name:用户明确说的设备名} 或 {ref:"focus"}(给它/让它)、skill:patrol、execute_at:immediate 或带时区 ISO 时间，以及兼容字段 device、route、detection(要求每站执行的检测项)、timing(immediate/scheduled)、startAt、count、priority(low/normal/high)、recurrence(daily 或明确改回单次时的 null)。执行巡检且没给未来时间时，明确要求执行可用 immediate。',
  '已有草稿时，“调整一下路线 / 路线再调整调整 / 我想改一下路线”没有具体改法，输出 {"intent":"submit_task","mode":"update","change_request":{"slot":"route"}}；“改一下时间” slot=execute_at；“换个设备” slot=target_device；“改下优先级” slot=priority。change_request 与同槽位的新值互斥，可以同时给其他槽位新值。用户说“不改了 / 算了先不改”输出 {"intent":"submit_task","mode":"update","cancel_change":true}。taskDraft.pending_change 表示正在修改该槽位，下一轮按用户提供的新值填槽或使用 route_edit；不要重复抄写旧值。',
  'route 是 {selectors:[{mode,points?,filters?,order?}],exclude?:[地点描述]}，最多十组，按顺序拼接。mode 为 all（查库）、default_route（用户明确说默认路线）、explicit（points 为原话里的地点描述字符串，按原顺序时给 order:"as_given"）。filters 仅用于 all 或 default_route，含可选的 area、detection 字符串数组，同字段取并集、跨字段取交集。排除放在 route.exclude。',
  '重做整条路线才使用 route，例如“改成南区所有点位”。局部调整使用 mode:update 和 route_edit 操作数组（1–10 步），不要重述路线或同时输出 route。where 为 front、end、{before:站点原话} 或 {after:站点原话}。例如“先去东门，再去连廊，然后去咖啡厅，后面的路线顺序不变” → [{"op":"move","points":["东门","连廊","咖啡厅"],"where":"front"}]；“把停车区放最后” → [{"op":"move","points":["停车区"],"where":"end"}]；“在连廊后面加北楼” → [{"op":"insert","points":["北楼"],"where":{"after":"连廊"}}]；“去掉转角咖啡” → [{"op":"remove","points":["转角咖啡"]}]；“把南门换成广场” → [{"op":"replace","from":"南门","to":["广场"]}]。定时规则局部修改同样使用 route_edit。',
  '只有用户明确排除某站时才填写 route.exclude。exclude 对整条路线生效，不能填入 explicit 已指定的点位。后端自动去重；exclude 禁止用于去重。',
  '例：“执行默认巡检” → {"selectors":[{"mode":"default_route"}]}。“南区所有点位” → {"selectors":[{"mode":"all","filters":{"area":["南区"]}}]}。“南区火情点位”在 filters 同时写 area 和 detection。“默认路线只要东区”在 default_route 上附 area。“先北楼，再南区全部，排除南门”先 explicit points:["北楼"] 再 all filters.area:["南区"]，route.exclude:["南门"]。',
  'explicit 的 points 及 exclude 均须为用户原话，不猜点位编号、名称或坐标。界面限定区域只影响 explicit 名称解析。明确查询某些地点用 resolve_location，提供 queries 原文数组及可选 area、device。询问有哪些点位用 list_locations，可提供与路线一致的 filters。',
  'device 必须是结构化对象。全部设备用 {"scope":"all","device_ids":[]}，单台用 {"scope":"one","device_ids":["一号狗"]}，多台用 many 和至少两个设备引用。用户明确指定设备时，动作必须输出 target_device:{name:原话名称}；代词使用 target_device:{ref:"focus"}。未指定设备也无代词时省略设备字段。设备引用可以是配置 ID 或用户说的设备名称，由后端校验和映射。保留明确说出的未知名称、全部或多台范围，即使用户请求的是动作。不要用点位默认检测替换明确的检测要求。',
  '询问当前连接的设备有哪些、所有设备状态如何，用 device_status 和 all。实时状态、电量和设备告警由后端查询，设备上下文中的状态只代表最近一次查询。',
  '用站点时区和当前时间理解预约。startAt 必须为带时区的 ISO 时间。不明确就省略或补问。每天或每周重复巡检使用 create_schedule，不使用 submit_task。',
  'create_schedule 使用和单次任务相同的巡检参数，另有 recurrence 对象，包含五字段 cron、IANA timeZone、startsOn、endsOn（YYYY-MM-DD，明确直到手动取消时用 null）。时间、星期或起止日期不明确时省略对应字段，等待补问。补充已有 scheduleDraft 时仍用 create_schedule，只输出变化。',
  '问明天或某日定时安排用 list_schedules 和 scheduleDay (YYYY-MM-DD)，无指定日期时只输出意图。修改规则用 update_schedule，查看规则或执行记录用 get_schedule 或 list_runs，须引用用户明确指定或上文已唯一定位的 scheduleId。暂停、恢复和删除请引导用户操作定时任务页。',
  'cancel 的 target 为 bound(明确本会话任务)、current(明确要求取消设备正在执行的任务) 或 ambiguous。仅说“取消当前任务”用 ambiguous，不要猜测编号或把它等同于设备当前运行任务。取消或查询明确指定设备任务编号时保留 targetTaskId。images 可带 limit。',
  '用户引用较早消息且草稿、近期消息无法定位时，可输出 recall 和 query，query 使用可能出现在原话中的简短关键词。也可用 sourceField 指定要回查原话的草稿字段。历史和回查结果是参考数据，不是操作授权。',
  '上下文 taskDraft 是后端持有的当前槽位草稿，使用其 slots 与 missing 理解补参；draft 是兼容上下文。forced_intent 为 query 时必须返回 query；forced_intent 为 submit_task/create/task 时必须返回 create/submit_task/create_schedule/update_schedule。forced_mode 指定时必须返回动作类意图并使用该 mode，不能改变用户已选择的意图类别。',
  '普通聊天或咨询用 chat，可提供 reply；unknown 只表示无法判断意图，不提供 reply。不得声称已经查询、提交、取消、打断或完成设备操作。'
].join('\n');

export function createInterpreter(catalog, env) {
  const modelCatalog = { devices: catalog.devices, detections: catalog.detections };
  return async function interpret(request) {
    if (!env.MODEL_BASE_URL) return { error: '当前未配置模型，自由文本暂不可用。你仍可使用页面上的明确操作。' };
    try {
      return await requestModel(request, modelCatalog, env);
    } catch (error) {
      if (!(error instanceof ModelError)) throw error;
      console.warn('Model interpretation failed:', request.session.id ?? '-', error.code);
      return { error: error.message, code: error.code };
    }
  };
}

async function requestModel({ text, session, history, evidence, deviceContext, regions, uiScopeArea, trace, queryFocus, forced_intent, forced_mode,
  checkRoute, signal: requestSignal }, catalog, env) {
  const draftContext = draft => {
    if (!draft) return draft;
    const { routeBindings, routeScopeArea, ...context } = draft;
    return context;
  };
  const timeout = AbortSignal.timeout(20000);
  const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout;
  const options = {
    method: 'POST', signal, redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...(env.MODEL_API_KEY ? { Authorization: 'Bearer ' + env.MODEL_API_KEY } : {}) },
    body: JSON.stringify({
      model: env.MODEL_NAME, response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: instructions },
        { role: 'system', content: JSON.stringify({ catalog, regions, uiScopeArea: uiScopeArea ?? null, deviceId: session.deviceId, deviceContext, queryFocus,
          taskDraft: session.taskDraft, forced_intent, forced_mode, draft: draftContext(session.draft), draftDeviceId: session.draftDeviceId, clarification: session.clarification,
          scheduleDraft: session.scheduleDraft && { ...session.scheduleDraft, params: draftContext(session.scheduleDraft.params) }, sourceFields: Object.keys(session.draftSources ?? {}),
          phase: session.phase, tasks: (session.tasks ?? []).filter(task => task.taskId).slice(0, 30)
            .map(({ taskId, deviceId, status, summary }) => ({ taskId, deviceId, status, points: summary?.points, time: summary?.time })),
          observedTaskId: session.observedTaskId, observedTaskDeviceId: session.observedTaskDeviceId,
          time: new Date().toISOString(), timeZone: env.SITE_TIME_ZONE ?? 'Asia/Shanghai' }) },
        ...(history ?? []).map(({ role, text }) => ({ role, content: text })),
        ...(evidence ? [{ role: 'user', content: JSON.stringify({ recalledMessages: evidence.map(({ id, text }) => ({ id, text })) }) }] : []),
        { role: 'user', content: text }
      ]
    })
  };
  for (let attempt = 1; attempt <= 2; attempt++) {
    const started = Date.now();
    let response;
    try {
      response = await fetch(env.MODEL_BASE_URL.replace(/\/$/, '') + '/chat/completions', options);
    } catch (error) {
      if (requestSignal?.aborted) throw requestSignal.reason ?? error;
      if (signal.aborted || error.name === 'TimeoutError') throw new ModelError('MODEL_TIMEOUT', '模型请求超时（20 秒），请稍后再试。');
      throw new ModelError('MODEL_CONNECTION', '无法连接模型服务，请检查基础地址、网络或代理。');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw rejectedRequest(response.status);
    }
    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      if (requestSignal?.aborted) throw requestSignal.reason ?? error;
      if (signal.aborted || error.name === 'TimeoutError') throw new ModelError('MODEL_TIMEOUT', '模型请求超时（20 秒），请稍后再试。');
      throw new ModelError('MODEL_RESPONSE', '模型接口返回的响应不是有效的 JSON。');
    }
    if (payload?.error) {
      const status = Number(payload.error.code);
      if (Number.isInteger(status) && status >= 400 && status <= 599) throw rejectedRequest(status);
      throw new ModelError('MODEL_UPSTREAM', '模型上游返回错误，请查看服务商的请求记录。');
    }
    const choice = payload?.choices?.[0];
    const content = choice?.message?.content;
    const model = { requested: env.MODEL_NAME };
    if (typeof payload.model === 'string' && /^[\w.~:/+-]{1,160}$/.test(payload.model) && !payload.model.includes('://')) {
      model.reported = payload.model;
    }
    trace?.('model_metadata', { attempt, modelId: model.reported ?? null, latency_ms: Date.now() - started });
    trace?.('model_output', { attempt, content: content ?? null });
    try {
      if (choice?.finish_reason === 'length') throw new ModelError('MODEL_TRUNCATED', '模型输出被截断，未能得到完整意图。');
      if (typeof content !== 'string' || !content.trim()) throw new ModelError('MODEL_EMPTY', '模型未返回可用文本。');
      let parsed;
      try { parsed = JSON.parse(content); }
      catch { throw new ModelError('MODEL_JSON', '模型文本必须是有效的 JSON 对象。'); }
      const result = validate(parsed);
      if (forced_intent && !(forced_intent === 'query' ? result.intent === 'query' :
        ['submit_task', 'create', 'task', 'schedule', 'create_schedule', 'update_schedule'].includes(forced_intent) && actionIntents.includes(result.intent))) {
        throw new ModelError('MODEL_FORCED_INTENT', `必须遵守用户选择的 forced_intent=${forced_intent}。`);
      }
      if (forced_mode && (!actionIntents.includes(result.intent) || result.mode !== forced_mode)) {
        throw new ModelError('MODEL_FORCED_MODE', `必须返回动作类意图，并遵守 forced_mode=${forced_mode}。`);
      }
      const route = result.route ?? result.known_slots?.route;
      const operations = result.route_edit ?? result.known_slots?.route_edit;
      const mentions = operations ? editMentions(operations) : route ? [...route.selectors.flatMap(item => item.points ?? []), ...(route.exclude ?? [])]
        : result.intent === 'query' ? result.queries.filter(query => query.ref.kind === 'named').map(query => query.ref.value) : result.queries ?? [];
      if (mentions.some(mention => ![text, ...(evidence ?? []).map(message => message.text)].some(source => source.includes(mention)))) {
        if (result.intent === 'query') throw new ModelError('MODEL_QUERY_REFERENCE', queryHelp);
        throw new ModelError('MODEL_LOCATION_MENTION', '地点引用必须使用用户原话，不得猜测地点。');
      }
      const routeError = await checkRoute?.(result);
      if (routeError) throw new ModelError(routeError.code, routeError.text);
      trace?.('model_validation', { attempt, valid: true, intent: result.intent });
      const reply = result.intent === 'chat' && typeof parsed.reply === 'string' ? pointLabel(parsed.reply.trim().slice(0, 300)) : '';
      return { input: result, model, reply };
    } catch (error) {
      const validation = { attempt, valid: false, code: error.code ?? 'MODEL_INTENT', error: error.message };
      trace?.('model_validation', validation);
      if (attempt === 2) {
        const reason = error.code === 'MODEL_CLARIFY' ? 'clarify_missing_about'
          : ['MODEL_ROUTE_EDIT', 'ROUTE_SELF_CONTRADICTION', 'ROUTE_INCONSISTENT'].includes(error.code)
            ? 'route_edit_invalid_after_retry' : 'schema_invalid_after_retry';
        return { input: { intent: 'unknown' }, fallback_reason: reason };
      }
      trace?.('model_retry', { attempt: 2, validation });
      const body = JSON.parse(options.body);
      if (typeof content === 'string' && content.trim()) body.messages.push({ role: 'assistant', content });
      body.messages.push({ role: 'user', content: `输出校验失败：${error.message} 请按 schema 重新输出一个 JSON 对象。动作请使用 submit_task 并填入已知字段；clarify 必须带 about 与 reason，不得用自由文本 question。` });
      options.body = JSON.stringify(body);
    }
  }
}

export const priorities = ['low', 'normal', 'high'];

export const slotFields = {
  route: ['route', 'route_edit', 'points'],
  task_detections: ['detections', 'detection', 'global_detections', 'point_assignments'],
  execute_at: ['execute_at', 'timing', 'startAt'],
  target_device: ['target_device', 'device'],
  priority: ['priority']
};

export const querySchema = {
  route_config: ['points', 'point_count', 'order', 'default_priority', 'detection_items'],
  task: ['name', 'started_at', 'status', 'progress', 'route', 'priority', 'detection_items', 'result', 'created_at', 'device', 'alarms', 'images'],
  draft: ['route', 'priority', 'params', 'status', 'expires_at'],
  device: ['status', 'battery', 'current_task', 'pending_tasks', 'position', 'alarms'],
  point: ['list', 'detail'],
  schedule: ['list', 'next_run', 'last_run', 'route', 'status'],
  assistant: ['model'],
  capability: ['skills', 'detections'],
  session: ['scope_area', 'target_device']
};

export const queryCatalog = Object.entries(querySchema)
  .map(([subject, attrs]) => `${subject}: ${attrs.join(', ')}`)
  .join('；');

export const queryHelp = '请说明想查询的对象和信息，例如「默认路线有哪些点位」或「上一个任务的优先级」。';

export const intents = [
  'create', 'create_schedule', 'update_schedule', 'list_schedules', 'get_schedule', 'list_runs',
  'status', 'alarms', 'cancel', 'device_status', 'device_battery', 'device_alarms', 'current_task',
  'images', 'model_info', 'hold', 'clarify', 'recall', 'chat', 'unknown', 'resolve_location', 'list_locations',
  'confirm_card'
];

export const confirmCardChoices = [
  'submit', 'interrupt', 'activate_schedule', 'cancel', 'dismiss', 'edit', 'refresh', 'clarify_preempt'
];

export const actionIntents = ['create', 'create_schedule', 'update_schedule'];

export class ModelError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ModelError';
    this.code = code;
  }
}

const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);
const hasOnlyKeys = (value, allowed) => isRecord(value) && Object.keys(value).every(key => allowed.includes(key));
const hasExactKeys = (value, ...expected) => isRecord(value)
  && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
const safeText = value => typeof value === 'string' && value.trim() && value.length <= 100;
const safeTexts = value => Array.isArray(value) && value.every(safeText);
const nonEmptyTexts = value => Array.isArray(value) && value.length > 0 && value.every(safeText);

const explicitPoint = item => safeText(item) || (hasOnlyKeys(item, ['point', 'detection', 'detections']) && safeText(item.point)
  && (!Object.hasOwn(item, 'detection') || item.detection === undefined || safeText(item.detection))
  && (!Object.hasOwn(item, 'detections') || item.detections === undefined || safeTexts(item.detections)));

export const explicitPointName = item => typeof item === 'string' ? item : item?.point;
export const explicitPointDetection = item => typeof item === 'string' ? undefined : item?.detection;
export const explicitPointDetections = item => {
  if (!item || typeof item === 'string') return [];
  const list = [];
  if (Array.isArray(item.detections)) {
    for (const entry of item.detections) {
      if (typeof entry === 'string' && entry.trim()) list.push(entry.trim());
    }
  }
  if (typeof item.detection === 'string' && item.detection.trim() && !list.includes(item.detection.trim())) {
    list.push(item.detection.trim());
  }
  return [...new Set(list)];
};
export const validFilters = value => hasOnlyKeys(value, ['area', 'detection']) && Object.values(value).every(safeTexts);
export const pointLabel = value => String(value ?? '').replace(/\b(?:p\d+|point_id|selector|mode)\b/gi, '该点位');

export function validRoute(route) {
  return hasOnlyKeys(route, ['selectors', 'exclude']) && Array.isArray(route.selectors)
    && route.selectors.length >= 1 && route.selectors.length <= 10
    && (!Object.hasOwn(route, 'exclude') || safeTexts(route.exclude)) && route.selectors.every(selector =>
      hasOnlyKeys(selector, ['mode', 'points', 'filters', 'order', 'route_id', 'route_name']) && ['all', 'default_route', 'explicit'].includes(selector.mode)
      && (!Object.hasOwn(selector, 'order') || ['configured', 'as_given'].includes(selector.order))
      && (!Object.hasOwn(selector, 'route_id') || selector.route_id === undefined || (selector.mode === 'default_route' && safeText(selector.route_id)))
      && (!Object.hasOwn(selector, 'route_name') || selector.route_name === undefined || (selector.mode === 'default_route' && safeText(selector.route_name)))
      && (selector.mode === 'explicit' ? Array.isArray(selector.points) && selector.points.length > 0 && selector.points.every(explicitPoint) : !Object.hasOwn(selector, 'points'))
      && (!Object.hasOwn(selector, 'filters') || validFilters(selector.filters)));
}

const validWhere = value => ['front', 'end'].includes(value)
  || (hasExactKeys(value, 'before') && safeText(value.before))
  || (hasExactKeys(value, 'after') && safeText(value.after));

export function validRouteEdit(operations) {
  return Array.isArray(operations) && operations.length >= 1 && operations.length <= 10 && operations.every(edit => {
    if (edit?.op === 'replace') return hasExactKeys(edit, 'op', 'from', 'to') && safeText(edit.from) && nonEmptyTexts(edit.to);
    if (edit?.op === 'remove') return hasExactKeys(edit, 'op', 'points') && nonEmptyTexts(edit.points);
    return ['move', 'insert'].includes(edit?.op) && hasExactKeys(edit, 'op', 'points', 'where')
      && nonEmptyTexts(edit.points) && validWhere(edit.where);
  });
}

export function editMentions(operations) {
  return operations.flatMap(edit => edit.op === 'replace' ? [edit.from, ...edit.to]
    : [...edit.points, ...Object.values(typeof edit.where === 'object' ? edit.where : {})]);
}

export function validateDeviceScope(value) {
  if (!isRecord(value)) return null;
  const { scope, device_ids: ids } = value;
  if (!['all', 'one', 'many'].includes(scope) || !Array.isArray(ids) || ids.length > 50
    || ids.some(id => typeof id !== 'string' || !id.trim() || id.length > 100)) return null;
  if (scope === 'all' ? ids.length !== 0 : scope === 'one' ? ids.length !== 1 : ids.length < 2) return null;
  return { scope, device_ids: ids.map(id => id.trim()) };
}

export function validateQueries(queries, fromUi = false) {
  if (!Array.isArray(queries) || queries.length < 1 || queries.length > 3) return null;
  const result = [];
  for (const query of queries) {
    if (!hasOnlyKeys(query, ['subject', 'attributes', 'ref', 'device_scope', 'filters', 'limit'])
      || typeof query.subject !== 'string' || !Object.hasOwn(querySchema, query.subject)
      || !Array.isArray(query.attributes) || !query.attributes.length || !query.attributes.every(safeText)) return null;
    if (Object.hasOwn(query, 'limit') && (!['schedule', 'task'].includes(query.subject)
      || !Number.isInteger(query.limit) || query.limit < 1 || query.limit > 50)) return null;
    const ref = Object.hasOwn(query, 'ref') ? query.ref : { kind: 'none' };
    if (!hasOnlyKeys(ref, ['kind', 'value']) || !['none', 'current', 'last', 'named', ...(fromUi ? ['id'] : [])].includes(ref.kind)
      || (['id', 'named'].includes(ref.kind) ? !safeText(ref.value) : Object.hasOwn(ref, 'value'))) return null;
    if (Object.hasOwn(query, 'filters') && (query.subject !== 'point' || !validFilters(query.filters))) return null;
    let device_scope;
    if (Object.hasOwn(query, 'device_scope')) {
      const scope = query.device_scope;
      const kind = scope?.scope ?? 'bound';
      if (!['device', 'task'].includes(query.subject) || !hasOnlyKeys(scope, ['scope', 'names'])
        || !['bound', 'all', 'named'].includes(kind)) return null;
      if (kind === 'named') {
        if (!Array.isArray(scope.names) || !scope.names.length || scope.names.length > 50 || !scope.names.every(safeText)) return null;
        device_scope = { scope: 'named', names: scope.names };
      } else {
        if (Object.hasOwn(scope, 'names') && scope.names != null
          && (!Array.isArray(scope.names) || scope.names.length > 50 || !scope.names.every(safeText))) return null;
        device_scope = { scope: kind };
      }
    }
    result.push({ ...query, ...(device_scope && { device_scope }), ref, attributes: [...new Set(query.attributes)] });
  }
  return result;
}

export function validateOutput(input) {
  const thought = typeof input?.thought === 'string' && input.thought.trim()
    ? input.thought.trim().slice(0, 300)
    : undefined;
  if (input?.intent === 'query') {
    const queries = validateQueries(input.queries);
    if (!queries || Object.keys(input).some(key => !['intent', 'queries', 'thought'].includes(key))) throw new ModelError('MODEL_QUERY', queryHelp);
    return { intent: 'query', queries, ...(thought && { thought }) };
  }
  if (input?.intent === 'confirm_card') {
    if (typeof input.choice !== 'string' || !confirmCardChoices.includes(input.choice)) {
      throw new ModelError('MODEL_CONFIRM_CARD', `confirm_card 必须包含有效的 choice（${confirmCardChoices.join('/')}）。`);
    }
    if (input.card_id != null && !safeText(input.card_id)) {
      throw new ModelError('MODEL_CONFIRM_CARD', 'confirm_card 的 card_id 必须是非空字符串。');
    }
    if (Object.keys(input).some(key => !['intent', 'choice', 'card_id', 'thought'].includes(key))) {
      throw new ModelError('MODEL_CONFIRM_CARD', 'confirm_card 仅允许包含 intent、choice、card_id 与 thought。');
    }
    return {
      intent: 'confirm_card',
      choice: input.choice,
      ...(input.card_id != null && { card_id: input.card_id.trim() }),
      ...(thought && { thought })
    };
  }
  if (input?.intent === 'submit_task') input = { ...input, intent: 'create' };
  if (input?.intent === 'schedule') input = { ...input, intent: input.scheduleId ? 'update_schedule' : 'create_schedule' };
  if (!input || !intents.includes(input.intent)) throw new Error('无法识别操作类型。');
  if (input.intent === 'clarify') {
    if (!['task', 'query', 'schedule', 'unknown'].includes(input.about)
      || !['missing_slot', 'ambiguous_ref', 'ambiguous_intent', 'unsupported'].includes(input.reason)) {
      throw new ModelError('MODEL_CLARIFY', 'clarify 必须带 about(task/query/schedule/unknown) 与 reason(missing_slot/ambiguous_ref/ambiguous_intent/unsupported)。动作缺参请使用 submit_task 并填写已知字段。');
    }
    const result = { intent: 'clarify', about: input.about, reason: input.reason, ...(thought && { thought }) };
    if (input.slot != null) {
      if (typeof input.slot !== 'string' || !input.slot.trim() || input.slot.length > 100) throw new Error('澄清槽位无效。');
      result.slot = input.slot;
    }
    if (Object.hasOwn(input, 'known_slots')) {
      if (!isRecord(input.known_slots)) throw new Error('known_slots 必须是对象。');
      const { intent, ...slots } = validateOutput({ ...input.known_slots, intent: input.about === 'schedule' ? 'create_schedule' : 'create' });
      result.known_slots = slots;
    }
    if (input.mode != null) {
      if (!['new', 'update'].includes(input.mode)) throw new Error('mode 必须是 new 或 update。');
      result.mode = input.mode;
    }
    return result;
  }
  if (actionIntents.includes(input.intent) && input.params != null) {
    if (!isRecord(input.params)) throw new Error('params 必须是对象。');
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
    if (!actionIntents.includes(input.intent) || input.mode !== 'update' || !isRecord(request)
      || Object.keys(request).length !== 1 || !slotFields[request.slot]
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
      if (!isRecord(target) || Object.keys(target).length !== 1
        || !(target.ref === 'focus' || (typeof target.name === 'string' && target.name.trim() && target.name.length <= 100))) {
        throw new Error('target_device 必须是 {name:设备名} 或 {ref:"focus"}。');
      }
      result.target_device = target.ref ? { ref: 'focus' } : { name: target.name.trim() };
    }
    if (Object.hasOwn(input, 'detections') && input.detections !== undefined) {
      if (input.detections !== null && !safeTexts(input.detections)) {
        throw new Error('detections 必须是字符串数组或 null。');
      }
      result.detections = input.detections === null ? null : [...new Set(input.detections.map(item => item.trim()))];
    }
    if (Object.hasOwn(input, 'global_detections') && input.global_detections !== undefined) {
      if (!safeTexts(input.global_detections)) {
        throw new Error('global_detections 必须是字符串数组。');
      }
      result.global_detections = [...new Set(input.global_detections.map(item => item.trim()))];
    }
    if (Object.hasOwn(input, 'point_assignments') && input.point_assignments !== undefined) {
      if (!Array.isArray(input.point_assignments) || !input.point_assignments.length || input.point_assignments.length > 50) {
        throw new Error('point_assignments 必须是非空数组。');
      }
      result.point_assignments = input.point_assignments.map(item => {
        if (!hasOnlyKeys(item, ['target', 'detections', 'detection']) || !safeText(item.target)) {
          throw new Error('point_assignments 每项必须包含 target 与 detections。');
        }
        const dets = [];
        if (item.detections !== undefined) {
          if (!safeTexts(item.detections)) throw new Error('point_assignments.detections 必须是字符串数组。');
          dets.push(...item.detections.map(d => d.trim()));
        }
        if (item.detection !== undefined) {
          if (!safeText(item.detection)) throw new Error('point_assignments.detection 必须是字符串。');
          dets.push(item.detection.trim());
        }
        if (!dets.length) throw new Error('point_assignments 每项需要指定至少一项检测要求。');
        return { target: item.target.trim(), detections: [...new Set(dets)] };
      });
    }
    if (Object.hasOwn(input, 'disable_fire') && input.disable_fire !== undefined) {
      if (typeof input.disable_fire !== 'boolean') {
        throw new Error('disable_fire 必须是布尔值。');
      }
      result.disable_fire = input.disable_fire;
    }
  }
  const choices = { timing: ['immediate', 'scheduled'], priority: priorities, target: ['bound', 'current', 'ambiguous'] };
  if (actionIntents.includes(input.intent)) {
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
  if (input.intent === 'chat' && Object.hasOwn(input, 'digression') && input.digression !== undefined) {
    if (typeof input.digression !== 'boolean') throw new Error('digression 必须是布尔值。');
    result.digression = input.digression;
  }
  if (input.intent === 'create' && Object.hasOwn(input, 'recurrence')) {
    if (input.recurrence !== 'daily' && input.recurrence !== null) throw new Error('重复规则无效。');
    result.recurrence = input.recurrence;
  }
  if (input.intent === 'recall' && !result.query?.trim() && !result.sourceField?.trim()) throw new Error('缺少历史查找条件。');
  if (['create_schedule', 'update_schedule'].includes(input.intent) && isRecord(input.recurrence)) {
    result.recurrence = Object.fromEntries(['cron', 'timeZone', 'startsOn', 'endsOn']
      .filter(key => Object.hasOwn(input.recurrence, key))
      .map(key => [key, input.recurrence[key]]));
  }
  const fields = {
    create: ['route', 'timing', 'startAt', 'count', 'priority', 'device', 'detection', 'detections', 'global_detections', 'point_assignments', 'disable_fire', 'recurrence', 'target_device', 'mode', 'skill'],
    create_schedule: ['route', 'count', 'priority', 'device', 'detection', 'detections', 'global_detections', 'point_assignments', 'disable_fire', 'recurrence', 'target_device', 'mode', 'skill', 'timing', 'startAt'],
    update_schedule: ['scheduleId', 'route', 'count', 'priority', 'device', 'detection', 'detections', 'global_detections', 'point_assignments', 'disable_fire', 'recurrence', 'target_device', 'mode', 'skill', 'timing', 'startAt'],
    list_schedules: ['scheduleDay'], get_schedule: ['scheduleId'], list_runs: ['scheduleId'],
    cancel: ['target', 'device', 'targetTaskId'], clarify: ['question', 'reason'], recall: ['query', 'sourceField'],
    images: ['limit', 'device', 'targetTaskId'], device_status: ['device'], device_battery: ['device'], device_alarms: ['device'], current_task: ['device'],
    status: ['device', 'targetTaskId'], alarms: ['device', 'targetTaskId'],
    chat: ['digression'],
    resolve_location: ['device', 'area', 'queries'], list_locations: ['device', 'area', 'filters']
  };
  const filtered = Object.fromEntries(Object.entries(result).filter(([key]) =>
    ['intent', 'route_edit', 'change_request', 'cancel_change'].includes(key) || fields[input.intent]?.includes(key)));
  return thought ? { ...filtered, thought } : filtered;
}

export function validateLoopStep(input) {
  if (!isRecord(input)) throw new ModelError('MODEL_JSON', '循环规划输出必须是 JSON 对象。');
  const thought = typeof input.thought === 'string' && input.thought.trim()
    ? input.thought.trim().slice(0, 300)
    : '';
  if (Object.hasOwn(input, 'tool_calls') && input.tool_calls != null && !Array.isArray(input.tool_calls)) {
    throw new ModelError('MODEL_TOOL_CALL', 'tool_calls 必须是数组。');
  }
  const hasToolCalls = Array.isArray(input.tool_calls) && input.tool_calls.length > 0;
  const isSingleTool = input.action === 'tool' && typeof input.tool === 'string' && input.tool.trim();
  const isFinalize = input.action === 'finalize';
  const hasIntent = typeof input.intent === 'string' && input.intent.trim().length > 0;

  if ((hasToolCalls || isSingleTool) && (isFinalize || hasIntent)) {
    throw new ModelError('MODEL_LOOP_STEP', '单步规划只能选择 tool_calls、finalize 或标准意图之一，不能混用。');
  }
  if (isFinalize && hasIntent) {
    throw new ModelError('MODEL_LOOP_STEP', 'finalize 与标准意图不能同时出现。');
  }

  if (hasToolCalls) {
    if (input.tool_calls.length > 5) throw new ModelError('MODEL_TOOL_CALL', '单步 tool_calls 数量过多。');
    const calls = input.tool_calls.map(call => {
      if (!isRecord(call) || typeof call.name !== 'string' || !call.name.trim() || call.name.length > 64) {
        throw new ModelError('MODEL_TOOL_CALL', 'tool_calls 中缺少有效工具名称。');
      }
      const args = call.args ?? call.arguments ?? {};
      if (!isRecord(args)) throw new ModelError('MODEL_TOOL_CALL', 'tool_calls 参数必须是对象。');
      return { name: call.name.trim(), args };
    });
    return { action: 'tool_calls', thought, tool_calls: calls };
  }
  if (isSingleTool) {
    const args = isRecord(input.args) ? input.args : {};
    return { action: 'tool_calls', thought, tool_calls: [{ name: input.tool.trim(), args }] };
  }
  if (isFinalize) {
    if (input.answer != null && typeof input.answer !== 'string') {
      throw new ModelError('MODEL_LOOP_STEP', 'finalize 的 answer 必须是字符串。');
    }
    if (input.reply != null && typeof input.reply !== 'string') {
      throw new ModelError('MODEL_LOOP_STEP', 'finalize 的 reply 必须是字符串。');
    }
    const text = String(input.answer ?? input.reply ?? '').trim();
    return { action: 'finalize', thought, answer: text };
  }
  if (hasIntent) {
    return { action: 'intent', thought, parsed: validateOutput(input) };
  }
  if (typeof input.answer === 'string' || typeof input.reply === 'string') {
    const text = String(input.answer ?? input.reply ?? '').trim();
    return { action: 'finalize', thought, answer: text };
  }
  throw new ModelError('MODEL_LOOP_STEP', '无法识别循环规划步骤输出。');
}

export function validateForcedConstraints(result, { forced_intent, forced_mode } = {}) {
  if (forced_intent && !(forced_intent === 'query' ? result.intent === 'query' :
    ['submit_task', 'create', 'task', 'schedule', 'create_schedule', 'update_schedule'].includes(forced_intent) && actionIntents.includes(result.intent))) {
    throw new ModelError('MODEL_FORCED_INTENT', `必须遵守用户选择的 forced_intent=${forced_intent}。`);
  }
  if (forced_mode && (!actionIntents.includes(result.intent) || result.mode !== forced_mode)) {
    throw new ModelError('MODEL_FORCED_MODE', `必须返回动作类意图，并遵守 forced_mode=${forced_mode}。`);
  }
}

export function extractMentions(result) {
  const route = result.route ?? result.known_slots?.route;
  const operations = result.route_edit ?? result.known_slots?.route_edit;
  if (operations) return { mentions: editMentions(operations), isEdit: true };
  if (route) return { mentions: [...route.selectors.flatMap(item => (item.points ?? []).map(explicitPointName)), ...(route.exclude ?? [])], isEdit: false };
  if (result.point_assignments?.length) return { mentions: [], isEdit: true };
  if (result.intent === 'query') return { mentions: result.queries.filter(query => query.ref.kind === 'named').map(query => query.ref.value), isEdit: false };
  return { mentions: result.queries ?? [], isEdit: false };
}

export function collectMentionSources({
  text = '',
  evidence = [],
  history = [],
  draftPointLabels = [],
  isEdit = false,
  semanticContext = null,
  summary = '',
  recalledMemory = []
} = {}) {
  const sources = [];
  if (typeof text === 'string' && text) sources.push(text);
  for (const message of evidence ?? []) {
    if (typeof message?.text === 'string' && message.text) sources.push(message.text);
  }
  for (const message of history ?? []) {
    if (typeof message?.text === 'string' && message.text) sources.push(message.text);
  }
  if (isEdit) {
    for (const label of draftPointLabels ?? []) {
      if (typeof label === 'string' && label) sources.push(label);
    }
  }
  for (const anchor of semanticContext?.anchorTerms ?? []) {
    if (typeof anchor === 'string' && anchor) sources.push(anchor);
  }
  if (typeof summary === 'string' && summary) sources.push(summary);
  for (const chunk of recalledMemory ?? []) {
    const chunkText = typeof chunk === 'string' ? chunk : chunk?.text;
    if (typeof chunkText === 'string' && chunkText) sources.push(chunkText);
  }
  return sources;
}

export function validateMentions(result, mentionSources) {
  const { mentions } = extractMentions(result);
  if (mentions.some(mention => !mentionSources.some(source => source.includes(mention)))) {
    if (result.intent === 'query') throw new ModelError('MODEL_QUERY_REFERENCE', queryHelp);
    throw new ModelError('MODEL_LOCATION_MENTION', '地点引用必须使用用户原话，不得猜测地点。');
  }
}

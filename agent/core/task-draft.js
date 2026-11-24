import { resolveDeviceScope } from './device-scope.js';
import { availablePoints } from './location-resolver.js';
import { expandRoute, migrateRoute, routeForExecution } from './route-selector.js';
import { inspectionSkill, priorities, priorityLabel } from './inspection-skill.js';

const empty = () => ({ state: 'empty' });
const names = { target_device: '设备', skill: '技能', route: '路线', execute_at: '执行时间', priority: '优先级', recurrence: '重复时间与有效期' };
const filled = (value, source, turn_id) => ({ state: 'filled', value, source, filled_at: new Date().toISOString(), ...(turn_id && { turn_id }) });
const deviceValue = device => ({ id: device.id, name: device.name });

export const changeSlots = ['route', 'execute_at', 'target_device', 'priority'];
export const slotFields = {
  route: ['route', 'route_edit', 'points'],
  execute_at: ['execute_at', 'timing', 'startAt'],
  target_device: ['target_device', 'device'],
  priority: ['priority']
};

export function draftValues(session) {
  const draft = session.taskDraft;
  return JSON.stringify({ slots: Object.fromEntries(Object.entries(draft?.slots ?? {}).map(([name, slot]) => {
    const value = name === 'route' ? slot.value?.materialized_points : slot.value;
    return [name, { state: slot.state, value }];
  })), count: session.draft?.count ?? 1, detection: session.draft?.detection });
}

export function changePrompt(session, catalog) {
  const draft = ensureTaskDraft(session, catalog);
  const slot = draft?.pending_change?.slot;
  if (!slot) return draftPrompt(session, catalog);
  const value = draft.slots[slot]?.value;
  const target = draft.slots.target_device.value?.id ?? null;
  const option = (label, selected) => ({ label, action: { type: 'draft_slot', draft_id: draft.draft_id,
    target_device: target, slot, value: selected } });
  const cancel = { label: '不改了', action: { type: 'cancel_change', draft_id: draft.draft_id } };
  const routes = draft.slots.route.value?.materialized_points ?? [];
  const route = routes.map(id => catalog.points.find(point => (point.point_id ?? point.id) === id)?.name ?? '已移除点位').join(' → ');
  const change_prompts = {
    route: { text: `当前路线：${route || '尚未指定'}。要怎么调整？你可以说：把某一站移到最前、在某站后加一站、去掉某站、把某站换成另一站，或者重新指定整条路线。`,
      options: [option('默认路线', { selectors: [{ mode: 'default_route' }] }), option('选择区域', { editor: 'area' })] },
    execute_at: { text: `当前执行时间：${value === 'immediate' ? '立即执行' : value ?? '尚未指定'}。要改到什么时候？`,
      options: [option('立即执行', 'immediate'), option('指定时间', { editor: 'time' })] },
    target_device: { text: `当前目标设备：${value?.name ?? '尚未指定'}。要改成哪台设备？`,
      options: catalog.devices.map(device => option(device.name, { name: device.name })) },
    priority: { text: `当前优先级：${priorityLabel(value, draft.slots.priority.source === 'default' ? 'default' : 'user')}。要改成什么？`,
      options: [option('低', 'low'), option('普通', 'normal'), option('高', 'high')] }
  };
  const prompt = change_prompts[slot];
  return { text: prompt.text, clarification: prompt.text, slotOptions: [...prompt.options, cancel] };
}

export function materializeDraftRoute(session, catalog) {
  const slot = session.taskDraft?.slots.route;
  if (slot?.state !== 'filled' || slot.value?.materialized_points) return;
  const declared = slot.value;
  const deviceId = session.taskDraft.slots.target_device.value?.id ?? session.deviceId;
  const pending = session.pending;
  const confirmedPreview = pending?.kind === 'submit' && pending.deviceId === deviceId
    && pending.draftVersion === session.taskDraft.version ? pending.routeSnapshot?.resolved_points : undefined;
  const points = confirmedPreview ?? expandRoute(declared, catalog, deviceId,
    { scopeArea: session.draft?.routeScopeArea, bindings: session.draft?.routeBindings, warn: false }).points?.map(point => point.pointId);
  slot.value = { declared, materialized_points: points ?? [], origin: 'declared', version: 1 };
}

function newDraft(session, catalog) {
  const skill = catalog.skills?.inspection ?? inspectionSkill;
  return { draft_id: crypto.randomUUID(), conversation_id: session.id, version: session.draftVersion ?? 0,
    status: 'collecting', slots: { target_device: empty(), skill: filled('patrol', 'default'), route: empty(),
      execute_at: filled(skill.defaults?.execute_at ?? 'immediate', 'default'),
      priority: filled(skill.default_priority ?? skill.defaults?.priority ?? 'normal', 'default') }, missing: [] };
}

export function refreshTaskDraft(session, catalog) {
  const draft = session.taskDraft;
  if (!draft) return;
  const required = (catalog.skills?.inspection ?? inspectionSkill).required_slots ?? inspectionSkill.required_slots;
  draft.missing = required.filter(name => draft.slots[name]?.state !== 'filled');
  if (draft.missing.length) draft.status = 'collecting';
  else if (draft.status !== 'awaiting_confirmation') draft.status = 'ready';
  const slots = draft.slots;
  session.draftDeviceId = slots.target_device.value?.id;
  session.draftVersion = draft.version;
  const projection = { ...session.draft };
  if (slots.route.state === 'filled') {
    projection.route = slots.route.value.declared ?? projection.route;
    projection.routeState = slots.route.value;
  } else {
    delete projection.route;
    delete projection.routeState;
  }
  projection.priority = slots.priority.value;
  projection.priority_source = slots.priority.source === 'default' ? 'default' : 'user';
  const time = slots.execute_at.value;
  projection.timing = time === 'immediate' ? 'immediate' : time ? 'scheduled' : undefined;
  if (time && time !== 'immediate') projection.startAt = time;
  else delete projection.startAt;
  session.draft = projection;
}

export function ensureTaskDraft(session, catalog) {
  if (session.taskDraft) {
    materializeDraftRoute(session, catalog);
    return session.taskDraft;
  }
  if (!session.draftDeviceId && !Object.keys(session.draft ?? {}).length) return null;
  const legacy = migrateRoute(session.draft ?? {});
  const draft = newDraft(session, catalog);
  draft.draft_id = session.pending?.id ?? session.id ?? draft.draft_id;
  const device = catalog.devices.find(item => item.id === (session.draftDeviceId ?? session.deviceId));
  if (device) draft.slots.target_device = filled(deviceValue(device), session.draftDeviceId ? 'draft' : 'conversation_default');
  if (legacy.route) draft.slots.route = filled(legacy.route, 'draft');
  if (legacy.priority && priorities.includes(legacy.priority)) draft.slots.priority = filled(legacy.priority, legacy.priority_source ?? 'draft');
  if (legacy.timing === 'scheduled') draft.slots.execute_at = legacy.startAt ? filled(legacy.startAt, 'draft') : empty();
  session.taskDraft = draft;
  session.draft = legacy;
  materializeDraftRoute(session, catalog);
  refreshTaskDraft(session, catalog);
  if (session.pending?.kind === 'submit' && session.pending.state === 'proposed' && !draft.missing.length) draft.status = 'awaiting_confirmation';
  return draft;
}

export function invalidateDraftCard(session) {
  if (session.pending?.state === 'proposed') session.pending.state = 'superseded';
  for (const message of session.messages ?? []) {
    const card = message.confirmation ?? message.card;
    if (card?.state === 'proposed') card.state = 'superseded';
  }
  session.locationChoice = null;
  session.pendingRouteEdit = null;
}

export function draftPrompt(session, catalog) {
  const draft = ensureTaskDraft(session, catalog);
  if (draft?.pending_change) return changePrompt(session, catalog);
  if (!draft) return { text: '你是想查询信息，还是下发任务？', readonly: true, clarificationChoice: { kind: 'intent' } };
  const device = draft.slots.target_device.value;
  const slot = draft.missing[0];
  const action = (label, value) => ({ label, action: { type: 'draft_slot', draft_id: draft.draft_id,
    target_device: device?.id ?? null, slot, value } });
  const options = slot === 'target_device' ? catalog.devices.map(item => action(item.name, { name: item.name }))
    : slot === 'route' ? [action('默认路线', { selectors: [{ mode: 'default_route' }] }),
      action('选择区域', { editor: 'area' }), action('指定点位', { editor: 'points' })]
      : slot === 'execute_at' ? [action('立即执行', 'immediate'), action('指定时间', { editor: 'time' })] : [];
  const questions = {
    recurrence: session.scheduleQuestion ?? '请说明重复执行时间和规则有效期。',
    target_device: '要下发给哪台设备？',
    route: device?.name ? `请为${device.name}选择巡检路线。` : '请选择巡检路线。',
    execute_at: '什么时候执行？',
    skill: '要执行哪种技能？'
  };
  const text = slot ? questions[slot] : '请核对巡检任务。';
  return { text, ...(slot && { clarification: text }), slotOptions: options };
}

export function errorPrompt(session, errors, catalog, { prefix = '', locationChoice, scopeOptions } = {}) {
  const draft = ensureTaskDraft(session, catalog);
  const error = errors[0];
  const device = draft?.slots.target_device.value;
  const deviceId = device?.id ?? session.deviceId;
  const deviceName = device?.name ?? '当前设备';
  const lines = [errors.map(item => item.text).join(' ')];
  const routeOption = (label, value) => ({
    label,
    action: { type: 'draft_slot', draft_id: draft.draft_id, target_device: device?.id ?? null, slot: 'route', value }
  });
  let slotOptions = [];
  if (error?.code === 'POINT_DETECTION' && draft && error.mismatches?.length) {
    const { mismatches, candidatePoints = [] } = error;
    const targetNames = candidatePoints.map(point => point.name);
    if (mismatches.length === 1) {
      const [item] = mismatches;
      const alternatives = Object.hasOwn(catalog.detections, item.requestedId)
        ? availablePoints(catalog.points, { deviceId }).filter(point => point.detection === item.requestedId) : [];
      const reqLabel = /检测$|报警$/u.test(item.requestedLabel) ? item.requestedLabel : `${item.requestedLabel}检测`;
      lines.push(alternatives.length
        ? `你可以改为在${item.name}查${item.supportedLabel}，或改去支持${reqLabel}的点位（${alternatives.map(p => p.name).join('、')}），也可以为${deviceName}重新选择巡检路线。`
        : `当前点位暂不支持${reqLabel}。你可以改为在${item.name}查${item.supportedLabel}，或为${deviceName}重新选择巡检路线。`);
      if (targetNames.length) {
        slotOptions.push(routeOption(`改查${item.name}${item.supportedLabel}`,
          { selectors: [{ mode: 'explicit', order: 'as_given', points: targetNames }] }));
      }
      if (alternatives.length) {
        slotOptions.push(routeOption(`改去支持${item.requestedLabel}的点位`,
          { selectors: [{ mode: 'all', filters: { detection: [item.requestedId] } }] }));
      }
    } else {
      lines.push(`你可以按各点位支持的检测项继续巡检，或为${deviceName}重新选择巡检路线。`);
      if (targetNames.length) {
        slotOptions.push(routeOption('按各点默认能力巡检',
          { selectors: [{ mode: 'explicit', order: 'as_given', points: targetNames }] }));
      }
    }
    slotOptions.push(
      routeOption('默认路线', { selectors: [{ mode: 'default_route' }] }),
      routeOption('选择区域', { editor: 'area' })
    );
  } else if (!locationChoice && !scopeOptions?.length && draft?.missing.length) {
    const fallback = draftPrompt(session, catalog);
    slotOptions = fallback.slotOptions ?? [];
    if (error?.code !== 'INVALID_ROUTE' && fallback.text && !lines[0].includes(fallback.text)) {
      lines.push(fallback.text);
    }
  }
  if (prefix) lines.push(prefix.trim());
  return {
    text: lines.join('\n'),
    clarification: lines[0],
    ...(slotOptions.length && { slotOptions })
  };
}

export function mergeTaskDraft(session, input, catalog, { focus, messageId, uiScopeArea, validateRoute } = {}) {
  const exists = session.taskDraft || session.draftDeviceId || Object.keys(session.draft ?? {}).length;
  if (exists && !input.mode) return { reply: { text: '修改当前草稿，还是新建一个任务？', fallbackReason: 'draft_mode_missing' } };
  const previous = ensureTaskDraft(session, catalog);
  let prefix = '';
  if (!previous || input.mode === 'new') {
    if (previous) {
      prefix = `已放弃上一个未完成的草稿（${previous.slots.target_device.value?.name ?? '未选设备'}巡检）。`;
      previous.status = 'superseded';
      invalidateDraftCard(session);
    }
    session.taskDraft = newDraft(session, catalog);
    session.draft = {};
    session.draftSources = {};
    session.scheduleDraft = null;
  }
  const draft = session.taskDraft;
  const before = draftValues(session);
  const errors = [];
  const put = (name, value, source = 'explicit') => {
    if (JSON.stringify(draft.slots[name].value) !== JSON.stringify(value) || draft.slots[name].state !== 'filled') {
      draft.slots[name] = filled(value, source, messageId);
    }
  };
  const requested = input.target_device;
  let selection;
  let source = 'explicit';
  if (requested?.ref === 'focus') {
    source = 'pronoun_focus';
    if (focus) selection = resolveDeviceScope(catalog, { scope: 'one', device_ids: [focus] }, session.deviceId, true);
    else { draft.slots.target_device = empty(); draft.awaitingDevice = true; }
  } else if (requested || input.device) {
    selection = resolveDeviceScope(catalog, input.device ?? { scope: 'one', device_ids: [requested?.name ?? requested?.id] }, session.deviceId, true);
  } else if (draft.slots.target_device.state !== 'filled' && !draft.awaitingDevice) {
    source = 'conversation_default';
    selection = resolveDeviceScope(catalog, undefined, session.deviceId, true);
  }
  if (selection?.error) errors.push({ code: 'DEVICE_NOT_FOUND', text: selection.error });
  else if (selection) { put('target_device', deviceValue(selection.devices[0]), source); delete draft.awaitingDevice; }
  if (input.skill != null) {
    if (['patrol', 'inspection', '巡检'].includes(input.skill)) put('skill', 'patrol');
    else errors.push({ code: 'UNSUPPORTED_SKILL', text: '当前可创建巡检任务，请选择巡检技能。' });
  }
  if (input.priority != null) {
    if (priorities.includes(input.priority)) put('priority', input.priority, 'user');
    else errors.push({ code: 'INVALID_PRIORITY', text: '请选择低、普通或高优先级。' });
  }
  const hasTime = Object.hasOwn(input, 'execute_at') || Object.hasOwn(input, 'timing') || Object.hasOwn(input, 'startAt');
  if (hasTime) {
    const time = input.execute_at ?? (input.timing === 'immediate' ? 'immediate' : input.startAt);
    if (time === 'immediate') put('execute_at', time);
    else if (typeof time === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(time) && new Date(time) > new Date()) put('execute_at', time);
    else errors.push({ code: 'INVALID_TIME', text: '请指定带时区的未来开始时间。' });
  }
  const params = input.params ?? {};
  const count = input.count ?? params.count;
  if (count != null) {
    if (Number.isSafeInteger(count) && count >= 1 && count <= 20) session.draft.count = count;
    else errors.push({ code: 'INVALID_COUNT', text: '巡检次数需为 1 到 20 的整数。' });
  }
  const hasDetection = Object.hasOwn(input, 'detection') || Object.hasOwn(params, 'detection');
  const rawDetection = hasDetection ? (Object.hasOwn(input, 'detection') ? input.detection : params.detection) : undefined;
  let detectionValid = true;
  if (hasDetection && rawDetection !== null && (typeof rawDetection !== 'string' || !rawDetection.trim() || rawDetection.length > 100)) {
    detectionValid = false;
    errors.push({ code: 'INVALID_DETECTION', text: '请说明需要的检测项目。' });
  }
  const routeUpdate = Object.hasOwn(input, 'route') || Object.hasOwn(input, 'points') || input.routeState?.origin === 'edited';
  const hadRoute = draft.slots.route.state === 'filled';
  const replacingRoute = routeUpdate && hadRoute && input.routeState?.origin !== 'edited';
  const effectiveDetection = hasDetection && detectionValid ? (rawDetection?.trim() || undefined)
    : replacingRoute ? undefined : session.draft.detection;
  let routeFailure;
  if (routeUpdate) {
    const change = migrateRoute(input);
    const candidate = { ...session.draft, ...change, detection: effectiveDetection, route: change.route, routeState: input.routeState, routeBindings: change.routeBindings,
      routeScopeArea: uiScopeArea ?? change.routeScopeArea, timing: 'immediate', recurrence: undefined };
    const checked = validateRoute?.(candidate, draft.slots.target_device.value?.id ?? session.deviceId);
    if (!change.route || checked?.routeError) {
      routeFailure = checked;
      errors.push(checked?.routeError ? { ...checked.routeError, text: checked.text } : { code: 'INVALID_ROUTE', text: '请选择默认路线，或指定巡检范围和点位。' });
    } else {
      const last = draft.slots.route.value;
      const materialized = checked?.command?.points.map(point => point.pointId)
        ?? expandRoute(routeForExecution(candidate, catalog).route, catalog, draft.slots.target_device.value?.id ?? session.deviceId,
          { bindings: candidate.routeBindings, scopeArea: candidate.routeScopeArea, warn: false }).points?.map(point => point.pointId);
      const unchanged = JSON.stringify(last?.materialized_points) === JSON.stringify(materialized);
      if (!unchanged) put('route', input.routeState ?? { declared: change.route, materialized_points: materialized ?? [],
        origin: 'declared', version: (last?.version ?? 0) + 1, ...(last && { previous_points: last.materialized_points }) });
      if (effectiveDetection) session.draft.detection = effectiveDetection;
      else delete session.draft.detection;
      session.draft.routeBindings = checked?.draft?.routeBindings ?? change.routeBindings;
      session.draft.routeScopeArea = candidate.routeScopeArea;
      delete session.draft.invalidRoute;
    }
  } else if (hasDetection && detectionValid) {
    if (hadRoute && validateRoute) {
      const checked = validateRoute({ ...session.draft, route: draft.slots.route.value.declared,
        routeState: draft.slots.route.value, detection: effectiveDetection, timing: 'immediate' }, draft.slots.target_device.value?.id ?? session.deviceId);
      if (checked?.routeError) {
        routeFailure = checked;
        errors.push({ ...checked.routeError, text: checked.text });
      } else if (effectiveDetection) session.draft.detection = effectiveDetection;
      else delete session.draft.detection;
    } else if (effectiveDetection) {
      session.draft.detection = effectiveDetection;
    } else {
      delete session.draft.detection;
    }
  }
  if (!routeUpdate && draft.slots.route.state === 'filled' && selection && !selection.error && validateRoute) {
    const checked = validateRoute({ ...session.draft, route: draft.slots.route.value.declared,
      routeState: draft.slots.route.value, timing: 'immediate' }, draft.slots.target_device.value?.id);
    if (checked?.routeError) {
      draft.slots.route = empty();
      errors.push({ ...checked.routeError, text: checked.text });
    }
  }
  const changed = before !== draftValues(session) || !previous || input.mode === 'new';
  if (changed) {
    invalidateDraftCard(session);
    draft.version = (session.draftVersion ?? 0) + 1;
    draft.status = 'collecting';
  }
  refreshTaskDraft(session, catalog);
  const pendingSlot = draft.pending_change?.slot;
  const supplied = {
    route: routeUpdate,
    execute_at: hasTime,
    target_device: Boolean(requested || input.device),
    priority: input.priority != null
  };
  const invalid = {
    route: Boolean(routeFailure) || errors.some(error => error.code === 'INVALID_ROUTE'),
    execute_at: errors.some(error => error.code === 'INVALID_TIME'),
    target_device: errors.some(error => error.code === 'DEVICE_NOT_FOUND'),
    priority: errors.some(error => error.code === 'INVALID_PRIORITY')
  };
  if (pendingSlot && supplied[pendingSlot] && !invalid[pendingSlot]) delete draft.pending_change;
  if (input.cancel_change) delete draft.pending_change;
  if (input.change_request) draft.pending_change = { slot: input.change_request.slot,
    since_turn: messageId ?? '', requested_at: new Date().toISOString() };
  const sourceFields = { route: 'route', execute_at: 'timing', priority: 'priority' };
  for (const [slot, field] of Object.entries(sourceFields)) {
    const turn = draft.slots[slot].turn_id;
    if (turn) session.draftSources = { ...session.draftSources, [field]: turn };
  }
  if (messageId) for (const field of ['count', 'detection']) {
    if (Object.hasOwn(input, field)) session.draftSources = { ...session.draftSources, [field]: messageId };
  }
  if (changed && previous && input.mode !== 'new' && selection?.devices?.[0]) prefix = `已改为${selection.devices[0].name}。`;
  return { draft, errors, prefix, routeFailure, changed };
}

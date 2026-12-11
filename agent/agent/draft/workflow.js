import {
  ensureTaskDraft,
  draftPrompt,
  errorPrompt,
  changePrompt,
  mergeTaskDraft,
  refreshTaskDraft,
  invalidateDraftCard,
  resolveTaskDetections,
  applyFollowUpDefaults,
  MAX_CLARIFY_PROMPTS
} from './task-draft.js';
import { resolveDeviceScope } from '../device-scope.js';
import { catalogDetectionDefs, expandRoute, migrateRoute, pointLabel, routeForExecution } from '../route/route-selector.js';
import { regionsOf } from '../semantic/location-resolver.js';
import { editRoute, routeDifference } from '../route/route-editor.js';
import { prioritySnapshot } from '../inspection-skill.js';
import { terminalTask } from '../task-state.js';
import { adaptDeviceSnapshot, triValue } from '../query/device-snapshot.js';
import { restoreLatestArchivedDraft } from '../memory/working-state.js';

export { resolveTaskDetections };

const say = text => ({ text });
const clarify = text => ({ text, clarification: text });

export function commandKey(command, timing) {
  const { startAt, ...fields } = command;
  return JSON.stringify({ ...fields, startAt: timing === 'scheduled' ? startAt : null });
}

export function prepare(draft, catalog, deviceId) {
  const result = prepareInspection(draft, catalog, deviceId);
  return result.command ?? result;
}

export function prepareInspection(input, catalog, deviceId, resolve, { dynamic = false, warn = true, displayScopeArea } = {}) {
  const draft = migrateRoute(input);
  if (draft.recurrence) return say('当前只能下发单次预约。请指定哪一天执行，或保留草稿等待重复计划功能。');
  if (!draft.route) return clarify(draft.invalidRoute ? '旧草稿的路线已失效，请重新说明要巡检的点位。' : '请选择默认路线，或指定巡检范围和点位。');
  const scopeArea = dynamic ? undefined : draft.routeScopeArea;
  const { route, bindings } = routeForExecution(draft, catalog);
  const expanded = expandRoute(route, catalog, deviceId, { scopeArea, bindings, resolve, dynamic, warn });
  const resolvedDraft = { ...draft, routeBindings: expanded.bindings };
  if (expanded.error) return { ...clarify(expanded.error.text), routeError: expanded.error,
    notices: expanded.notices, candidateDraft: resolvedDraft };
  const { points, locations, groups, notices, pointStates } = expanded;
  if (displayScopeArea && locations.some(p => !regionsOf(p).includes(displayScopeArea)) && !notices.some(n => n.code === 'SCOPE_MISMATCH')) {
    notices.push({ code: 'SCOPE_MISMATCH', text: pointLabel(`当前限定区域为${displayScopeArea}，本路线包含其他区域的点位。`) });
  }

  const resolvedDetections = resolveTaskDetections(draft, locations, catalog);
  if (resolvedDetections.error) {
    return {
      ...clarify(resolvedDetections.error.text),
      routeError: resolvedDetections.error,
      expandedPoints: points.map(p => p.pointId),
      candidateDraft: resolvedDraft
    };
  }

  const defs = catalogDetectionDefs(catalog);
  const { assignedPerPoint, pointPlan, globalDetections, globalDetectionLabels, notices: detectionNotices } = resolvedDetections;
  const finalNotices = [...notices, ...detectionNotices];
  const hasAnyPointDetection = assignedPerPoint.some(list => list.length > 0);
  const commandPoints = points.map((point, index) => {
    const { capabilities, ...rest } = point;
    return {
      ...rest,
      detections: assignedPerPoint[index] ?? []
    };
  });
  const finalLocations = locations.map((loc, index) => {
    const assigned = assignedPerPoint[index] ?? [];
    const skillLabel = assigned.length
      ? assigned.map(code => defs[code]?.name ?? catalog.detections?.[code] ?? code).join('、')
      : (hasAnyPointDetection ? '常规巡检' : '');
    return {
      ...loc,
      detections: assigned,
      skill: skillLabel
    };
  });

  const missing = text => ({ ...clarify(text), draft: resolvedDraft });
  const invalidTime = text => ({ ...clarify(text), routeError: { code: 'INVALID_TIME' } });
  if (!draft.timing) return missing('请告诉我现在执行，还是指定开始时间。');
  if (draft.timing === 'scheduled') {
    if (!draft.startAt) return missing('请指定带时区的计划开始时间。');
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(draft.startAt)) {
      return invalidTime('请指定带时区的计划开始时间。');
    }
  }
  const start = draft.timing === 'immediate' ? new Date() : new Date(draft.startAt);
  if (!Number.isFinite(start.getTime()) || (draft.timing === 'scheduled' && start <= new Date())) {
    return invalidTime('请指定未来的开始时间。');
  }
  const priority = prioritySnapshot(draft, catalog.skills?.inspection);
  return {
    command: {
      points: commandPoints,
      global_detections: globalDetections,
      startAt: start.toISOString(),
      count: draft.count ?? 1,
      priority: priority.priority
    },
    draft: { ...resolvedDraft, ...priority },
    locations: finalLocations,
    pointPlan,
    global_detections: globalDetections,
    globalDetectionLabels,
    groups,
    notices: finalNotices,
    pointStates,
    routeDiff: routeDifference(draft.routeState?.previous_points, commandPoints.map(point => point.pointId),
      catalog, draft.routeState?.last_edits)
  };
}

export function planRouteEdit(draft, input, catalog, deviceId, { uiScopeArea, trace } = {}) {
  const declared = draft?.routeState?.declared ?? draft?.route;
  if (!declared) return { error: { code: 'MISSING_ROUTE', text: '还没有路线可以修改。请选择默认路线，或指定巡检范围和点位。' } };
  const state = draft.routeState;
  const before = state?.materialized_points ?? expandRoute(declared, catalog, deviceId,
    { bindings: draft.routeBindings, scopeArea: draft.routeScopeArea, warn: false }).points?.map(point => point.pointId);
  if (!before?.length) return { error: { code: 'MISSING_ROUTE', text: '还没有可编辑的路线，请重新核对巡检点位。' } };
  const edited = editRoute(before, input.route_edit, catalog,
    { area: uiScopeArea, selections: input.routeSelections, decisions: input.routeEditDecisions, trace });
  if (edited.error) return edited;
  if (edited.unchanged) {
    const [operation] = input.route_edit;
    const last = input.route_edit.length === 1 && operation.op === 'move' && operation.where === 'end' && operation.points.length === 1;
    return { unchanged: true, text: last ? `${pointLabel(operation.points[0])}已经是最后一站，路线没有变化。` : '路线没有变化。' };
  }
  const replaced = new Set(edited.operations.filter(op => op.op === 'replace').map(op => op.from));
  const cleanedBindings = draft.routeBindings && Object.fromEntries(Object.entries(draft.routeBindings).map(([key, binding]) => {
    if (!replaced.has(binding?.id)) return [key, binding];
    const { detection, detections, ...rest } = binding;
    return [key, rest];
  }));
  return { route: declared, routeBindings: cleanedBindings,
    routeState: { declared, materialized_points: edited.points, origin: 'edited', version: (state?.version ?? 1) + 1,
      previous_points: before, last_edits: edited.operations } };
}

export function routeEditError(session, input, error, uiScopeArea) {
  const { index, candidates, key, canMove, missing } = error;
  const edit = input.route_edit[index];
  const choices = candidates?.map(point => ({ label: point.name, value: point.point_id })) ?? [];
  let text = error.text;
  if (canMove) choices.push({ label: '移到该位置', value: 'move' });
  if (missing && ['move', 'remove'].includes(edit?.op)) {
    text += `要把「${pointLabel(missing)}」加入路线吗？`;
    choices.push({ label: '加入到该位置', value: 'insert' });
  }
  if (!choices.length) return { text, errorCode: error.code, readonly: true };
  choices.push({ label: canMove ? '保持不变' : '取消', value: 'dismiss' });
  const pending = { id: crypto.randomUUID(), draftId: session.taskDraft?.draft_id ?? null, draftVersion: session.draftVersion ?? 0,
    input, index, key, missing, uiScopeArea, values: choices.map(choice => choice.value) };
  session.pendingRouteEdit = pending;
  return { text, errorCode: error.code, routeClarification: error.clarification,
    slotOptions: choices.map(({ label, value }) => ({ label,
      action: { type: 'route_edit_choice', draft_id: pending.draftId, pending_edit_id: pending.id, value } })) };
}

export async function handle(session, input, tools, catalog, messageId, uiScopeArea) {
  if (input.intent === 'cancel_change') {
    if (!session.taskDraft || input.draft_id !== session.taskDraft.draft_id) return { text: '这个选项已过期。', readonly: true };
    delete session.taskDraft.pending_change;
    return { text: '已取消本次修改。原任务草稿已保留。' };
  }
  if (input.intent === 'draft_slot') {
    const draft = session.taskDraft;
    if (!draft || input.draft_id !== draft.draft_id || input.target_device !== (draft.slots.target_device.value?.id ?? null)) {
      return say('这个选项已过期，请使用当前草稿的选项。');
    }
    if (input.value?.editor) {
      const prompts = { area: '请告诉我要巡检哪个区域。', points: '请按顺序告诉我要巡检的点位。', time: '请告诉我具体执行时间。' };
      return { text: prompts[input.value.editor] ?? '请补充任务信息。', readonly: true };
    }
    input = { intent: 'create', mode: 'update', [input.slot]: input.value };
  }
  if (input.intent === 'choose_location') return chooseLocation(session, input, tools, catalog);
  if (input.intent === 'replace_location') return replaceLocation(session, input, tools, catalog);
  if (input.intent === 'hold') {
    session.clarification = null;
    return say('本轮未发起设备操作。已有草稿可以继续修改。');
  }
  if (input.intent === 'clarify') {
    return { ...clarify(input.question || '请说明要查询还是发起巡检，以及具体对象。'), kind: 'chat' };
  }
  if (input.intent === 'cancel') {
    const selection = resolveDeviceScope(catalog, input.device, session.deviceId, true);
    if (selection.error) return clarify(selection.error);
    const [defaultDevice] = selection.devices;
    const explicit = input.targetTaskId;
    const observedDevice = session.observedTaskDeviceId ?? session.deviceId;
    const targetsObserved = explicit && explicit === session.observedTaskId && (!input.device || observedDevice === defaultDevice.id);
    const external = !input.selectedTaskId && (input.target === 'current'
      || (input.target !== 'bound' && targetsObserved
        && !session.tasks?.some(task => task.taskId === explicit && (task.deviceId ?? session.deviceId) === observedDevice)));
    let task;
    if (external) {
      const deviceId = input.device || !targetsObserved ? defaultDevice.id : observedDevice;
      const status = adaptDeviceSnapshot(deviceId, await tools.deviceStatus(deviceId));
      const taskId = triValue(status.current_task)?.device_task_id;
      if (triValue(status.state) !== 'busy' || !validDeviceTaskId(taskId) || (explicit && taskId !== explicit)) {
        return clarify('未能核对要取消的设备当前任务，请重新查询后指定任务。');
      }
      task = { taskId, deviceId };
    } else {
      const found = chooseTask(session, input, input.device ? [defaultDevice.id] : undefined,
        input.device ? defaultDevice.id : observedDevice);
      if (!found.task) return found.reply;
      task = found.task;
    }
    const deviceId = task.deviceId ?? defaultDevice.id;
    const name = catalog.devices.find(device => device.id === deviceId)?.name ?? deviceId;
    return { text: '请核对要取消的任务。',
      proposal: { kind: 'cancel', deviceId, taskId: task.taskId, localTaskId: task.id, current: Boolean(external),
        details: { device: name, points: task.summary?.points } } };
  }
  if (!['create', 'submit_task', 'review'].includes(input.intent)) return say('可以说明巡检点位、路线和执行时间，或查询当前任务。');
  if (session.phase === 'dispatch_unknown') return say('上一条下发未取得明确回执，请先核实设备记录。');

  if (input.intent === 'review') {
    if (!session.taskDraft && !Object.keys(session.draft ?? {}).length && session.archivedDrafts?.length) {
      restoreLatestArchivedDraft(session);
    }
    const active = ensureTaskDraft(session, catalog);
    if (active?.missing.length) return draftPrompt(session, catalog);
    const selection = resolveDeviceScope(catalog, input.device, session.draftDeviceId ?? session.deviceId, true);
    if (selection.error) return clarify(selection.error);
    return reviewInspection(session, migrateRoute(session.draft), selection.devices[0], tools, catalog, { uiScopeArea });
  }
  const validateRoute = (candidate, deviceId) => prepareInspection(candidate, catalog, deviceId, tools.resolve_location);
  let routeUpdate;
  let target = session;
  if (input.route_edit) {
    target = structuredClone(session);
    ensureTaskDraft(target, catalog);
    const routeState = target.taskDraft?.slots.route.value;
    routeUpdate = planRouteEdit({ ...target.draft, routeState }, input, catalog, target.draftDeviceId ?? target.deviceId,
      { uiScopeArea, trace: tools.trace });
    if (routeUpdate.error) {
      if (routeUpdate.error.code === 'MISSING_ROUTE' && target.taskDraft?.missing.includes('route')) {
        return { ...draftPrompt(target, catalog), text: routeUpdate.error.text, readonly: true };
      }
      return routeEditError(session, input, routeUpdate.error, uiScopeArea);
    }
    if (routeUpdate.unchanged) {
      const clearChange = session.taskDraft?.pending_change?.slot === 'route';
      if (clearChange) delete session.taskDraft.pending_change;
      return { text: routeUpdate.text, readonly: !clearChange };
    }
  }
  const merged = mergeTaskDraft(target, { ...input, ...routeUpdate }, catalog, { focus: tools.queryFocus, messageId, uiScopeArea,
    validateRoute });
  if (merged.reply) return merged.reply;
  let { draft, errors, prefix, routeFailure, changed } = merged;
  if (routeUpdate && errors.length) return { text: errors[0].text, errorCode: errors[0].code, readonly: true };
  if (errors.length && (
    (errors[0]?.code === 'DEFAULT_ROUTE_AMBIGUOUS' && (draft.clarify_counts?.default_route ?? 0) >= MAX_CLARIFY_PROMPTS)
    || (errors[0]?.code === 'POINT_REGION_AMBIGUOUS' && (draft.clarify_counts?.point_region ?? 0) >= MAX_CLARIFY_PROMPTS)
  )) {
    const resolvedCode = errors[0].code;
    const { applied } = applyFollowUpDefaults(target, catalog);
    if (applied.length) {
      errors = errors.filter(err => err.code !== resolvedCode);
      changed = true;
    }
  }
  if (errors.length) {
    const error = errors[0];
    const choice = routeFailure?.routeError?.choice;
    let locationChoice;
    if (choice?.candidates?.length) {
      session.locationChoice = { ...choice, id: crypto.randomUUID(), deviceId: session.draftDeviceId,
        draftVersion: session.draftVersion, candidateDraft: routeFailure.candidateDraft, uiScopeArea };
      const { candidateDraft, ...visible } = session.locationChoice;
      locationChoice = visible;
    }
    const prompt = errorPrompt(session, errors, catalog, { prefix, locationChoice, scopeOptions: error.scopeOptions });
    return { ...prompt, errorCode: error.code, scopeOptions: error.scopeOptions, ...(locationChoice && { locationChoice }) };
  }
  if (draft.missing.length) {
    const { applied } = applyFollowUpDefaults(target, catalog);
    if (applied.length) changed = true;
  }
  if (draft.missing.length) {
    const prompt = draftPrompt(target, catalog);
    return { ...prompt, text: prefix ? `${prefix.trim()}\n${prompt.text}` : prompt.text };
  }
  if (!changed) {
    if (draft.pending_change) return changePrompt(target, catalog);
    if (input.cancel_change) return { text: '已取消本次修改。原任务草稿已保留。' };
    const fields = Object.keys(input).filter(key => !['intent', 'mode', 'cancel_change'].includes(key));
    if (!fields.length) return { text: '想改哪一项？', fallbackReason: 'empty_update' };
    const label = input.route || input.route_edit ? '路线' : '任务参数';
    return { text: `当前${label}已经是这样，没有变化。` };
  }
  const device = catalog.devices.find(item => item.id === target.draftDeviceId);
  const reply = reviewInspection(target, target.draft, device, tools, catalog, { uiScopeArea });
  if (reply.proposal) draft.status = 'awaiting_confirmation';
  if (routeUpdate) {
    if (!reply.proposal) return { ...reply, readonly: true };
    Object.assign(session, target);
    const points = reply.proposal.details.locations.map(point => point.name);
    return { ...reply, text: `已更新路线（共 ${points.length} 个点位）：${points.join(' → ')}。请核对巡检任务。` };
  }
  const pendingPrompt = draft.pending_change ? changePrompt(target, catalog) : null;
  return { ...reply, ...(pendingPrompt?.slotOptions && { slotOptions: pendingPrompt.slotOptions }),
    text: prefix + reply.text + (pendingPrompt ? ' ' + pendingPrompt.text : '') };
}

export function inspectionProposal(prepared, device, { draftVersion, groupId, uiScopeArea } = {}) {
  const { command, locations, draft, groups, notices, pointStates, routeDiff } = prepared;
  const global_detections = prepared.global_detections ?? command.global_detections ?? [];
  const globalDetectionLabels = prepared.globalDetectionLabels ?? [];
  const displayRoute = draft.routeState?.origin === 'edited'
    ? { selectors: [{ mode: 'explicit', order: 'as_given', points: locations.map(point => point.name) }] } : draft.route;
  return {
    kind: 'submit',
    deviceId: device.id,
    draft,
    draftVersion,
    groupId,
    uiScopeArea,
    details: {
      device: device.name,
      points: locations.map(({ name, skill, detections }) => ({ name, skill, detections })),
      locations,
      global_detections,
      globalDetectionLabels,
      groups,
      notices,
      routeDiff,
      time: draft.timing === 'immediate' ? '立即执行' : draft.startAt,
      count: command.count,
      prioritySnapshot: prioritySnapshot(draft),
      route: displayRoute
    },
    commandKey: commandKey(command, draft.timing),
    routeSnapshot: {
      route: draft.route,
      resolved_points: command.points.map(p => p.pointId),
      groups,
      notices: notices.map(item => item.code),
      pointStates,
      expanded_at: new Date().toISOString()
    }
  };
}

function reviewInspection(session, next, targetDevice, tools, catalog, options = {}) {
  const { change, fields = {}, messageId, previous, uiScopeArea } = options;
  const prepared = prepareInspection(next, catalog, targetDevice.id, tools.resolve_location, { displayScopeArea: uiScopeArea });
  if (prepared.routeError) {
    const error = prepared.routeError;
    const choice = !previous && error.choice?.candidates.length ? {
      ...error.choice, id: crypto.randomUUID(), deviceId: targetDevice.id, draftVersion: session.draftVersion ?? 0,
      candidateDraft: prepared.candidateDraft, uiScopeArea
    } : null;
    if (choice) session.locationChoice = choice;
    else if (!previous) session.locationChoice = null;
    const { candidateDraft, ...visible } = choice ?? {};
    return { text: prepared.text + ' 本次修改未生效。', errorCode: error.code, scopeOptions: error.scopeOptions,
      ...(choice && { locationChoice: visible }) };
  }
  if (next.invalidRoute && !prepared.command) return { text: prepared.text, clarification: prepared.clarification };
  const updateDraft = (change || previous) && (!previous || previous.draftVersion === (session.draftVersion ?? 0));
  if (updateDraft) {
    invalidateDraftCard(session);
    session.draft = prepared.draft ?? next;
    session.draftDeviceId = targetDevice.id;
    session.draftVersion = (session.draftVersion ?? 0) + 1;
    const sources = session.draftSources ?? {};
    session.draftSources = Object.fromEntries(Object.keys(session.draft).flatMap(field => {
      const source = Object.hasOwn(fields, field) || (field === 'route' && fields.points) ? messageId : sources[field];
      return source ? [[field, source]] : [];
    }));
    if (session.taskDraft) {
      const old = session.taskDraft.slots.route.value;
      const points = prepared.command?.points.map(point => point.pointId) ?? [];
      const routeState = { declared: session.draft.route, origin: 'declared', materialized_points: points,
        version: (old?.version ?? 0) + 1, ...(old && { previous_points: old.materialized_points }) };
      session.taskDraft.slots.route = { state: 'filled', value: routeState, source: 'user', filled_at: new Date().toISOString() };
      if (session.draft.taskDetections && session.taskDraft.slots.task_detections?.state !== 'filled') {
        session.taskDraft.slots.task_detections = {
          state: 'filled',
          value: session.draft.taskDetections,
          source: 'user',
          filled_at: new Date().toISOString()
        };
      }
      session.taskDraft.version = session.draftVersion;
      if (prepared.command && session.taskDraft.pending_change?.slot === 'route') delete session.taskDraft.pending_change;
      refreshTaskDraft(session, catalog);
    }
  }
  session.locationChoice = null;
  if (!prepared.command) return { text: prepared.text, clarification: prepared.clarification };
  if (change && !previous && session.taskDraft?.missing.length) {
    return draftPrompt(session, catalog);
  }
  const draftVersion = previous && !updateDraft ? previous.draftVersion : session.draftVersion;
  if (session.taskDraft) session.taskDraft.status = 'awaiting_confirmation';
  const importantNotices = (prepared.notices ?? [])
    .filter(item => ['POINT_CAPABILITY_SCOPED', 'GLOBAL_DETECTION_SCOPE', 'FIRE_ALWAYS_ON', 'DEFAULT_APPLIED'].includes(item.code))
    .map(item => item.text);
  const replyText = importantNotices.length
    ? `${importantNotices.join(' ')} 请核对巡检任务。`
    : '请核对巡检任务。';
  return {
    text: replyText,
    proposal: inspectionProposal(prepared, targetDevice,
      { draftVersion, groupId: previous?.groupId ?? previous?.id, uiScopeArea })
  };
}

export function withSelectedPoint(draft, key, candidate) {
  const routeBindings = { ...draft.routeBindings,
    [key]: { ...draft.routeBindings?.[key], id: candidate.point_id, match: 'selected', name: candidate.name } };
  return { ...draft, routeBindings };
}

function chooseLocation(session, input, tools, catalog) {
  const choice = session.locationChoice;
  const candidate = choice?.candidates.find(item => item.point_id === input.pointId);
  const device = catalog.devices.find(item => item.id === choice?.deviceId);
  if (session.phase !== 'draft' || !device || !candidate || choice.id !== input.id || choice.draftVersion !== (session.draftVersion ?? 0)
    || !choice.candidateDraft) return say('这组选项已失效，请重新核对草稿。');
  return reviewInspection(session, withSelectedPoint(choice.candidateDraft, choice.key, candidate), device, tools, catalog,
    { change: true, uiScopeArea: choice.uiScopeArea });
}

function replaceLocation(session, input, tools, catalog) {
  const pending = session.pending;
  if (session.phase !== 'draft' || pending?.kind !== 'submit' || pending.state !== 'proposed' || pending.id !== input.id
    || pending.expiresAt <= Date.now()) return say('这张卡片已失效，请重新核对任务。');
  const device = catalog.devices.find(item => item.id === pending.deviceId);
  const location = pending.details.locations?.[input.index];
  const choice = location?.alternatives.find(item => item.point_id === input.pointId);
  if (!device || !choice || !location.key) return say('请选择卡片中提供的点位。');
  if (pending.draft?.routeState?.origin === 'edited') {
    return handle(session, { intent: 'create', mode: 'update',
      route_edit: [{ op: 'replace', from: location.point_id, to: [choice.point_id] }] }, tools, catalog);
  }
  return reviewInspection(session, withSelectedPoint(pending.draft, location.key, choice), device, tools, catalog,
    { previous: pending, uiScopeArea: pending.uiScopeArea });
}

function validDeviceTaskId(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256;
}

function chooseTask(session, input, deviceIds, deviceCurrentId = session.deviceId) {
  const tasks = (session.tasks ?? []).filter(task => task.taskId && (!deviceIds || deviceIds.includes(task.deviceId ?? session.deviceId)));
  let candidates = tasks.filter(task => !terminalTask(task.status));
  if (input.selectedTaskId || input.targetTaskId) {
    const matches = tasks.filter(item => input.selectedTaskId ? item.id === input.selectedTaskId : item.taskId === input.targetTaskId);
    if (!matches.length) return { reply: clarify('在所选设备和本会话中没找到这个任务，请核对任务编号。') };
    if (matches.length === 1) return terminalTask(matches[0].status) ? { reply: say('该任务已结束。') } : { task: matches[0] };
    candidates = matches.filter(task => !terminalTask(task.status));
  }
  const observedElsewhere = input.target !== 'bound' && session.observedTaskId
    && (session.observedTaskDeviceId ?? session.deviceId) === deviceCurrentId
    && !tasks.some(task => task.taskId === session.observedTaskId && (task.deviceId ?? session.deviceId) === deviceCurrentId);
  const deviceCurrent = Boolean(input.offerDeviceCurrent || observedElsewhere);
  if (candidates.length === 1 && !deviceCurrent && !input.requireChoice && !input.targetTaskId) return { task: candidates[0] };
  if (!candidates.length && !deviceCurrent) return { reply: clarify('本会话没有可取消的任务。如需停止设备当前运行的任务，请明确说明。') };
  return { reply: { ...clarify('请选择要取消的任务。如需停止其他系统的任务，请明确说明要取消设备当前运行的任务。'),
  taskChoices: { intent: input.intent, deviceCurrent, ...(deviceCurrent && { deviceCurrentId }), ...(input.limit && { limit: input.limit }), items: candidates.map(task => ({
    id: task.id, taskId: task.taskId, deviceId: task.deviceId, status: task.status, summary: task.summary
  })) } } };
}

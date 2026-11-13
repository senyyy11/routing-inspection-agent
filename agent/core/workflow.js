import { resolveDeviceScope } from './device-scope.js';
import { expandRoute, migrateRoute, pointLabel } from './route-selector.js';
import { prioritySnapshot } from './inspection-skill.js';
import { terminalTask } from './task-state.js';
import { adaptDeviceSnapshot, triValue } from './device-snapshot.js';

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
  const expanded = expandRoute(draft.route, catalog, deviceId, { scopeArea, bindings: draft.routeBindings, resolve, dynamic, warn });
  const resolvedDraft = { ...draft, routeBindings: expanded.bindings };
  if (expanded.error) return { ...clarify(expanded.error.text), routeError: expanded.error,
    notices: expanded.notices, candidateDraft: resolvedDraft };
  const { points, locations, groups, notices, pointStates } = expanded;
  if (displayScopeArea && locations.some(p => p.region !== displayScopeArea) && !notices.some(n => n.code === 'SCOPE_MISMATCH')) {
    notices.push({ code: 'SCOPE_MISMATCH', text: pointLabel(`当前限定区域为${displayScopeArea}，本路线包含其他区域的点位。`) });
  }
  const requested = value => Object.entries(catalog.detections).find(([id, name]) => value === id || value === name)?.[0] ?? value;
  const unsupported = points.flatMap((point, index) => [draft.detection, locations[index].requestedDetection]
    .some(detection => detection && requested(detection) !== point.detection) ? [`${locations[index].name}（仅支持${locations[index].skill}）`] : []);
  if (unsupported.length) return { ...clarify(`${unsupported.join('、')}暂不支持指定的检测项，请修改点位或检测要求。`), routeError: { code: 'POINT_DETECTION' } };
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
  return { command: { points, startAt: start.toISOString(), count: draft.count ?? 1, priority: priority.priority },
    draft: { ...resolvedDraft, ...priority }, locations, groups, notices, pointStates };
}

export async function handle(session, input, tools, catalog, messageId, uiScopeArea) {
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
  if (!['create', 'review'].includes(input.intent)) return say('可以说明巡检点位、路线和执行时间，或查询当前任务。');
  if (session.phase === 'dispatch_unknown') return say('上一条下发未取得明确回执，请先核实设备记录。');

  const selection = resolveDeviceScope(catalog, input.device, session.draftDeviceId ?? session.deviceId, true);
  if (selection.error) return clarify(selection.error);
  const [targetDevice] = selection.devices;
  if (input.intent === 'review') return reviewInspection(session, migrateRoute(session.draft), targetDevice, tools, catalog, { uiScopeArea });
  const { intent, device, ...fields } = input;
  if (!Object.keys(fields).length && !device) return clarify('请说明本轮要新增或修改的巡检参数。');
  const current = migrateRoute(session.draft);
  const routeUpdate = Object.hasOwn(fields, 'route') || Object.hasOwn(fields, 'points');
  const changes = routeUpdate ? migrateRoute(fields) : fields;
  const next = { ...current, ...changes };
  if (Object.hasOwn(fields, 'priority')) next.priority_source = 'user';
  if (routeUpdate) {
    next.route = changes.route;
    next.routeBindings = changes.routeBindings;
    next.routeScopeArea = uiScopeArea ?? changes.routeScopeArea;
    next.invalidRoute = changes.invalidRoute;
  }
  if (fields.timing === 'immediate') delete next.startAt;
  return reviewInspection(session, next, targetDevice, tools, catalog, { change: true, fields, messageId, uiScopeArea });
}

export function inspectionProposal(prepared, device, { draftVersion, groupId, uiScopeArea } = {}) {
  const { command, locations, draft, groups, notices, pointStates } = prepared;
  return { kind: 'submit', deviceId: device.id, draft, draftVersion, groupId, uiScopeArea,
    details: { device: device.name, points: locations.map(({ name, skill }) => ({ name, skill })), locations, groups, notices,
      time: draft.timing === 'immediate' ? '立即执行' : draft.startAt,
      count: command.count, prioritySnapshot: prioritySnapshot(draft), route: draft.route },
    commandKey: commandKey(command, draft.timing),
    routeSnapshot: { route: draft.route, resolved_points: command.points.map(p => p.pointId), groups,
      notices: notices.map(item => item.code), pointStates, expanded_at: new Date().toISOString() } };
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
    session.draft = prepared.draft ?? next;
    session.draftDeviceId = targetDevice.id;
    session.draftVersion = (session.draftVersion ?? 0) + 1;
    const sources = session.draftSources ?? {};
    session.draftSources = Object.fromEntries(Object.keys(session.draft).flatMap(field => {
      const source = Object.hasOwn(fields, field) || (field === 'route' && fields.points) ? messageId : sources[field];
      return source ? [[field, source]] : [];
    }));
  }
  session.locationChoice = null;
  if (!prepared.command) return { text: prepared.text, clarification: prepared.clarification };
  const draftVersion = previous && !updateDraft ? previous.draftVersion : session.draftVersion;
  return { text: '请核对巡检任务。', proposal: inspectionProposal(prepared, targetDevice,
    { draftVersion, groupId: previous?.groupId ?? previous?.id, uiScopeArea }) };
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

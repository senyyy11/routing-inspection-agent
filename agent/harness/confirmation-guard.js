import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { commandKey, inspectionProposal, prepareInspection } from '../agent/draft/workflow.js';
import { cancelReceiptLabels, normalizeTaskStatus, taskLabels, terminalTask } from '../agent/task-state.js';
import { dispatchPolicy, readDeviceSnapshot } from './dispatch-policy.js';
import { prioritySnapshot } from '../agent/inspection-skill.js';
import { routeDifference } from '../agent/route/route-editor.js';

export const CONFIRMATION_TTL_MS = 90_000;
const validity = CONFIRMATION_TTL_MS;
const stopTimeout = 8_000;
const stopped = new Set(['canceled', 'cancelled']);
const waiting = new Set(['accepted', 'canceling', 'cancelling', 'pending']);
export const problem = (status, message) => Object.assign(new Error(message), { status });
const say = text => ({ text });
export const routeHash = (key, states) => createHash('sha256').update(JSON.stringify([key, states])).digest('hex');

export async function issueConfirmation(session, proposal, tools, catalog) {
  const id = randomUUID();
  const pending = { ...proposal, id, state: 'proposed', deviceId: proposal.deviceId ?? session.deviceId,
    draftVersion: proposal.draftVersion ?? session.draftVersion ?? 0, groupId: proposal.groupId ?? id };
  if (proposal.kind === 'submit') {
    pending.draftId = session.taskDraft?.draft_id;
    pending.draft = proposal.draft ?? structuredClone(session.draft);
    const slot = session.taskDraft?.slots.route;
    const route = slot?.value;
    const points = proposal.routeSnapshot?.resolved_points;
    if (route?.origin === 'declared' && points && JSON.stringify(points) !== JSON.stringify(route.materialized_points)) {
      const previous_points = route.materialized_points;
      const refreshed = { ...route, materialized_points: points, previous_points, version: route.version + 1 };
      slot.value = refreshed;
      session.draft = { ...session.draft, routeState: refreshed };
      pending.draft = { ...pending.draft, routeState: refreshed };
      session.taskDraft.version++;
      pending.draftVersion = session.draftVersion = session.taskDraft.version;
      session.pendingRouteEdit = null;
      if (catalog) pending.details = { ...pending.details, routeDiff: routeDifference(previous_points, points, catalog) };
    }
    pending.device_state_at_confirm = proposal.device_state_at_confirm ?? await readDeviceSnapshot(tools);
    Object.assign(pending, dispatchPolicy(pending.device_state_at_confirm, pending.draft.timing, prioritySnapshot(pending.draft).priority));
    if (pending.deviceId !== session.deviceId) {
      const conversationDevice = catalog?.devices.find(item => item.id === session.deviceId)?.name ?? session.deviceId;
      pending.crossDeviceHint = `此任务将下发给${pending.details.device}（当前会话属于${conversationDevice}）`;
      pending.options = (pending.options ?? []).map(option => ({ ...option,
        label: option.choice === 'submit' ? `确认下发给${pending.details.device}`
          : option.choice === 'interrupt' ? `确认打断并下发给${pending.details.device}` : option.label }));
    }
    if (session.taskDraft) session.taskDraft.status = 'awaiting_confirmation';
  }
  if (proposal.kind === 'schedule') {
    pending.draftId = session.taskDraft?.draft_id;
    if (pending.deviceId !== session.deviceId) {
      const origin = catalog?.devices.find(item => item.id === session.deviceId)?.name ?? session.deviceId;
      pending.crossDeviceHint = `此任务将下发给${pending.details.device}（当前会话属于${origin}）`;
    }
  }
  if (pending.routeSnapshot) pending.routeSnapshot = { ...pending.routeSnapshot,
    route_snapshot_hash: routeHash(pending.commandKey, pending.routeSnapshot.pointStates) };
  pending.createdAt = Date.now();
  pending.expiresAt = pending.createdAt + validity;
  session.pending = pending;
}

export function checkConfirmation(session, action) {
  const pending = session.pending;
  if (!Object.hasOwn(action, 'draft_id') || !Number.isSafeInteger(action.draft_version)
    || action.draft_id !== (pending?.draftId ?? null) || action.draft_version !== pending?.draftVersion) {
    throw problem(409, '任务内容已更新，请重新确认。');
  }
  if (pending?.state !== 'proposed' || pending.id !== action.id || pending.expiresAt <= Date.now()
    || (pending.draftId && (pending.draftId !== session.taskDraft?.draft_id || pending.draftVersion !== session.taskDraft.version))
    || !pending.deviceId || (pending.kind === 'submit' && !pending.draft && pending.draftVersion !== (session.draftVersion ?? 0))) {
    throw problem(409, '这次确认已失效，请核对当前任务后重新确认。');
  }
  if (pending.kind === 'schedule') {
    if (!['activate_schedule', 'dismiss'].includes(action.choice)) throw problem(409, '当前卡片不支持这项操作。');
    return pending;
  }
  const choices = pending.kind === 'cancel' ? ['cancel', 'dismiss']
    : ['dismiss', 'refresh', ...(!pending.mayPreempt ? ['edit'] : []),
      ...(pending.options ?? []).map(option => option.choice)];
  if (!choices.includes(action.choice)) throw problem(409, '当前卡片不支持这项操作，请重新核对。');
  if (action.choice !== 'dismiss' && (pending.kind === 'cancel'
    ? !pending.current && !session.tasks?.some(task => task.id === pending.localTaskId && task.taskId === pending.taskId
      && (task.deviceId ?? session.deviceId) === pending.deviceId && !terminalTask(task.status))
    : session.phase !== 'draft')) {
    throw problem(409, '任务状态已变化，请刷新后重新核对。');
  }
  return pending;
}

function refreshCard(pending, snapshot, text) {
  return { text, proposal: {
    kind: 'submit', deviceId: pending.deviceId, draft: pending.draft, draftVersion: pending.draftVersion,
    details: pending.details, commandKey: pending.commandKey, groupId: pending.groupId ?? pending.id,
    routeSnapshot: pending.routeSnapshot, uiScopeArea: pending.uiScopeArea,
    device_state_at_confirm: snapshot
  } };
}

async function waitForStop(tools, deadline) {
  while (Date.now() < deadline) {
    const timeout = new AbortController();
    const snapshot = await Promise.race([
      delay(Math.max(0, deadline - Date.now()), null, { signal: timeout.signal }),
      readDeviceSnapshot(tools)
    ]).finally(() => timeout.abort());
    if (!snapshot || Date.now() >= deadline) break;
    if (snapshot.state === 'idle') return true;
    await delay(Math.min(400, Math.max(0, deadline - Date.now())));
  }
  return false;
}

async function cancelTask(pending, tools) {
  if (pending.current) {
    const status = await readDeviceSnapshot(tools);
    if (status.state !== 'busy' || status.taskId !== pending.taskId) {
      return say('设备当前运行的任务已变化，请重新查询后确认。');
    }
  }
  const result = await tools.cancel(pending.taskId);
  const normalized = normalizeTaskStatus(result.status);
  const reason = typeof result.reason === 'string' ? ` ${result.reason}` : '';
  const status = typeof normalized === 'string' && Object.hasOwn(cancelReceiptLabels, normalized)
    ? cancelReceiptLabels[normalized] : taskLabels[normalized] ?? '取消结果待核实';
  return say(`任务 ${pending.taskId}：${status}。${reason}`);
}

export async function executeConfirmation(session, action, tools, store, catalog, turn) {
  const pending = checkConfirmation(session, action);
  const rejected = ['dismiss', 'edit'].includes(action.choice);
  const claimed = { ...pending, state: rejected ? 'rejected' : 'confirmed' };
  const operation = {
    confirmationId: pending.id, deviceId: pending.deviceId, choice: action.choice, state: claimed.state,
    draftVersion: pending.draftVersion,
    device_state_at_confirm: pending.device_state_at_confirm ?? null,
    previousTaskId: pending.device_state_at_confirm?.taskId ?? pending.taskId ?? null
  };
  if (!await store.claimConfirmation({ ...session, pending: claimed, operation }, pending.id, undefined, turn)) {
    throw problem(409, '这张卡片已失效，请重新核对。');
  }
  session.pending = null;
  session.operation = operation;
  if (action.choice === 'dismiss' && pending.kind === 'submit') {
    session.taskDraft = null;
    session.draft = {};
    session.draftDeviceId = null;
    session.draftSources = {};
    session.clarification = null;
    session.locationChoice = null;
    session.pendingRouteEdit = null;
    session.draftVersion = (session.draftVersion ?? 0) + 1;
    return say('已撤回这次操作提议。');
  }
  if (pending.kind === 'submit' && session.taskDraft) session.taskDraft.status = 'ready';
  if (rejected && session.taskDraft) delete session.taskDraft.pending_change;
  if (rejected) return say(action.choice === 'edit' ? '请在聊天中告诉我需要修改哪些参数。' : '已撤回这次操作提议。');
  if (action.choice === 'cancel') {
    const reply = await cancelTask(pending, tools);
    operation.state = 'cancel_replied';
    operation.feedback = reply.text;
    return reply;
  }

  const draft = pending.draft ?? session.draft;
  const prepared = prepareInspection(draft, catalog, pending.deviceId, undefined,
    { warn: false, displayScopeArea: pending.uiScopeArea });
  const { command, pointStates } = prepared;
  if (!command) {
    operation.state = 'draft_invalid';
    return say(`点位或任务条件已变化。${prepared.text} 请修改后重新核对。`);
  }
  const key = commandKey(command, draft.timing);
  if (key !== pending.commandKey || (pending.routeSnapshot && routeHash(key, pointStates) !== pending.routeSnapshot.route_snapshot_hash)) {
    operation.state = 'draft_changed';
    const device = catalog.devices.find(item => item.id === pending.deviceId);
    return { text: '点位发生变化，请重新确认。', proposal: inspectionProposal(prepared, device,
      { draftVersion: pending.draftVersion, groupId: pending.groupId, uiScopeArea: pending.uiScopeArea }) };
  }

  const snapshot = await readDeviceSnapshot(tools);
  operation.device_state_at_execution = snapshot;
  const previous = pending.device_state_at_confirm;
  const stateChanged = !previous || snapshot.state !== previous.state || snapshot.taskId !== previous.taskId
    || snapshot.priority !== previous.priority;
  if (action.choice === 'refresh' || stateChanged) {
    operation.state = 'reconfirmation_required';
    return refreshCard(pending, snapshot, action.choice === 'refresh'
      ? '已重新检查设备状态。' : '设备状态已变化，请核对同一张卡片的新选项。');
  }

  let notice = '';
  if (action.choice === 'interrupt') {
    const taskId = snapshot.taskId;
    operation.state = 'cancelling_previous';
    await store.saveOperation(session);
    let confirmed = false;
    try {
      const deadline = Date.now() + stopTimeout;
      const receipt = await tools.cancel(taskId, '因另一次任务下发被打断');
      operation.cancelStatus = receipt.status;
      confirmed = stopped.has(receipt.status) || (waiting.has(receipt.status) && await waitForStop(tools, deadline));
    } catch (error) {
      console.error('Previous task cancellation failed:', session.id, error.code ?? error.name);
      operation.cancelStatus = 'unknown';
    }
    if (!confirmed) {
      operation.state = 'cancel_not_confirmed';
      return say('当前任务未能确认中断，新任务尚未下发。可以重新核对并重试，或放弃本次下发。');
    }
    operation.previousStopped = true;
    notice = `原任务 ${taskId} 已停止。`;
  }
  operation.state = 'submitting_new';
  let result;
  try {
    await store.saveOperation(session);
    if (draft.timing === 'immediate') command.startAt = new Date().toISOString();
    result = await tools.submit(command, pending.details, pending.id, pending.draftVersion);
  } catch (error) {
    console.error('Task submission failed:', session.id, error.code ?? error.name);
    operation.state = session.phase === 'dispatch_unknown' ? 'dispatch_unknown' : 'submit_failed';
    return say(notice + (session.phase === 'dispatch_unknown'
      ? '新任务下发结果待核实。' : '新任务未发送，可以重新核对并重试。'));
  }
  if (result.status === 'rejected') {
    operation.state = 'submit_failed';
    return say(`${notice}机器狗拒绝新任务：${result.reason ?? '原因未知'}。可以重新核对并重试。`);
  }
  if (!result.id) {
    operation.state = 'dispatch_unknown';
    return say(`${notice}未收到可确认的新任务编号或状态，请核实设备记录。`);
  }
  operation.state = 'dispatched';
  operation.taskId = result.taskId;
  operation.deviceStatus = result.status;
  const status = result.status === 'running' ? '已开始巡检' : taskLabels[result.status];
  return { text: `${notice}任务 ${result.taskId} ${status}。`,
    dispatch: { id: result.id, taskId: result.taskId, deviceId: pending.deviceId, status: result.status } };
}

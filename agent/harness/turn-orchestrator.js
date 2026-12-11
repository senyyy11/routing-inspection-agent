import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { taskTools } from './task-tools.js';
import { checkConfirmation, executeConfirmation, issueConfirmation, problem } from './confirmation-guard.js';
import { createDeviceLock } from './device-lock.js';
import { createRequestManager } from './request-manager.js';
import { turnInput } from './turn-input.js';
import { recentContext } from '../agent/memory/context.js';
import { formatTurnChunk } from '../agent/memory/recall.js';
import { createTaskMemoryRecord, mergeTaskReport } from '../agent/memory/task-memory.js';
import { getWorkingStateView, reconcileWorkingState, syncWorkingState } from '../agent/memory/working-state.js';
import { resolveLocation } from '../agent/semantic/location-resolver.js';
import { PREEMPT_CLARIFY_REPLY, matchPendingCardCommand } from '../agent/semantic/voice-terminology.js';
import { adaptDeviceSnapshot, triValue, unavailableSnapshot } from '../agent/query/device-snapshot.js';

const stages = {
  device_status: '正在查询设备状态', device_alarms: '正在查询设备告警', create: '正在提交巡检任务',
  interrupt: '正在等待打断回执', status: '正在查询任务进度',
  cancel: '正在等待取消回执', alarms: '正在查询任务告警', images: '正在获取巡检图片'
};

const isDeviceError = error => error?.name === 'DeviceError';
const observableTaskStatuses = new Set(['queued', 'accepted', 'running', 'completed', 'canceled', 'cancelled', 'failed']);

const draftToken = session => session.draftBase ?? {
  id: session.taskDraft?.draft_id ?? null, version: session.draftVersion ?? session.taskDraft?.version ?? 0,
  pendingId: session.pending?.id ?? null, pendingState: session.pending?.state ?? null, operation: session.operation ?? null
};

function normalizeSink(progress) {
  if (typeof progress === 'function') {
    return { stage: progress, thinkingStep: () => {}, thinkingDelta: () => {}, answerDelta: () => {} };
  }
  return {
    stage: progress?.stage ?? (() => {}),
    thinkingStep: progress?.thinkingStep ?? (() => {}),
    thinkingDelta: progress?.thinkingDelta ?? (() => {}),
    answerDelta: progress?.answerDelta ?? (() => {})
  };
}

function abortable(operation, signal) {
  if (!signal) return operation();
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener('abort', aborted, { once: true });
    Promise.resolve().then(operation).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', aborted));
  });
}

function defaultDeviceQueries(call) {
  return {
    invalidate() {},
    async read(deviceId, trace) {
      try {
        const raw = await call(deviceId, 'device_status');
        trace?.('device_response', { deviceId, attempt: 1, raw });
        const snapshot = adaptDeviceSnapshot(deviceId, raw, Date.now(), trace);
        trace?.('device_snapshot', snapshot);
        return snapshot;
      } catch (error) {
        trace?.('device_read_failed', { deviceId, attempt: 1, reason: error.message });
        const snapshot = unavailableSnapshot(deviceId, Date.now());
        trace?.('device_snapshot', snapshot);
        return snapshot;
      }
    }
  };
}

export function createTurnOrchestrator({
  store,
  device,
  runTurn,
  catalog,
  loadCatalog = () => catalog,
  schedules,
  queryLog = event => console.info(JSON.stringify(event)),
  deviceQueries,
  deviceLock = createDeviceLock(),
  requests,
  requestConfig,
  busyChats = new Set(),
  observedDevices = new Map(),
  queryFocus = new Map(),
  getSession,
  metrics,
  memoryStore,
  memoryRecall,
  summarizer,
  contextAssembler
}) {
  const deviceCall = typeof device === 'function' ? device : (...args) => device.call(...args);
  const queries = deviceQueries ?? defaultDeviceQueries(deviceCall);
  const requestManager = requests ?? createRequestManager(store, requestConfig);
  const confirmingChats = new Set();
  const confirmationRequests = new Map();
  const active = new Set();
  const backgroundTasks = new Set();
  const trackBackground = fn => {
    const task = Promise.resolve().then(fn).catch(() => {});
    backgroundTasks.add(task);
    task.finally(() => backgroundTasks.delete(task));
    return task;
  };
  const knownDevice = id => catalog.devices.some(item => item.id === id);

  const loadSession = getSession ?? (async id => {
    const session = await store.get(id);
    if (!session) throw problem(404, '会话不存在。');
    return session;
  });

  const api = {
    responseTimeoutMs: (requestConfig?.timeoutMs ?? 60000) + 5000,
    drain: () => Promise.all([requestManager.drain(), ...active, ...backgroundTasks, Promise.resolve(queryLog.flush?.())]),
    async cancelRequest(id, clientRequestId) {
      await loadSession(id);
      if (typeof clientRequestId !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(clientRequestId)) throw problem(400, '消息请求标识无效。');
      const cancelled = await requestManager.cancel(id, clientRequestId);
      return { cancelled, session: await loadSession(id) };
    },
    async send(id, body, progress = () => {}) {
      const sink = normalizeSink(progress);
      const turnId = body.client_request_id ?? body.turnId ?? randomUUID();
      if (body.client_request_id != null && body.turnId != null && body.client_request_id !== body.turnId) {
        throw problem(400, '消息请求标识不一致。');
      }
      if (typeof turnId !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(turnId)) throw problem(400, '消息请求标识无效。');
      const payload = JSON.stringify({ ...body, client_request_id: undefined, turnId: undefined });
      const operation = signal => api.performSend(id, { ...body, turnId }, sink, signal);
      if (body.action?.type === 'confirm') {
        const key = id + '/' + turnId;
        const previous = confirmationRequests.get(key);
        if (previous) {
          if (previous.payload !== payload) throw problem(409, '同一请求标识不能用于不同内容。');
          return previous.promise;
        }
        const promise = operation().finally(() => confirmationRequests.delete(key));
        confirmationRequests.set(key, { payload, promise });
        return promise;
      }
      await loadSession(id);
      return requestManager.submit(id, turnId, payload, operation, sink.stage);
    },
    async performSend(id, body, progress, signal) {
      const sink = normalizeSink(progress);
      const emitStage = sink.stage;
      const startedAt = Date.now();
      const parsed = turnInput(body);
      const { action, text } = parsed;
      let { input } = parsed;
      const uiScopeArea = body.ui_scope_area ?? null;
      if (uiScopeArea !== null && (typeof uiScopeArea !== 'string' || !uiScopeArea.trim() || uiScopeArea.length > 100)) {
        throw problem(400, '区域限定无效。');
      }
      const turnId = body.turnId ?? null;
      if (turnId !== null && (typeof turnId !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(turnId))) {
        throw problem(400, '消息请求标识无效。');
      }
      const confirming = action?.type === 'confirm';
      if (confirming ? confirmingChats.has(id) : busyChats.has(id)) throw problem(409, '上一条还在处理中。');
      const busy = confirming ? confirmingChats : busyChats;
      busy.add(id);
      let complete;
      const lifetime = new Promise(resolve => { complete = resolve; });
      active.add(lifetime);
      let lockedDevice;
      let lockedConfirmChat = false;
      try {
        const session = await loadSession(id);
        const baseDraft = structuredClone(draftToken(session));
        if (session.archivedAt) throw problem(409, '会话已归档，可查看历史记录。');
        const replay = existing => {
          const user = existing.find(message => message.role === 'user');
          const assistant = existing.find(message => message.role === 'assistant');
          const stored = user?.body.action;
          const sameAction = action ? isDeepStrictEqual(action, stored) : !stored;
          if (user?.body.text !== text || !sameAction || (user.body.ui_scope_area ?? null) !== uiScopeArea) {
            throw problem(409, '同一请求标识不能用于不同内容。');
          }
          if (!assistant) throw problem(409, '此请求已记录，结果待核实。请先查看会话记录。');
          return { session, reply: assistant.body, userMessageId: user.id, assistantMessageId: assistant.id, replayed: true };
        };
        if (turnId) {
          const prior = await store.findTurn?.(id, turnId) ?? [];
          if (prior.length) return replay(prior);
        }
        if (['default_route', 'draft_slot'].includes(action?.type)) {
          const draft = session.taskDraft;
          const target = draft ? draft.slots.target_device.value?.id ?? null : session.deviceId;
          if (action.draft_id !== (draft?.draft_id ?? null) || action.target_device !== target) {
            throw problem(409, '这个选项已过期，请使用当前草稿的选项。');
          }
          if (action.type === 'default_route') input.mode = draft ? 'update' : 'new';
        }
        if (action?.type === 'choose_interpretation') {
          const previous = await store.history(id, 80);
          const choice = previous.findLast(message => message.role === 'assistant')?.clarificationChoice;
          if (!choice || choice.id !== action.id || (choice.kind === 'intent') !== Boolean(action.forced_intent)) {
            throw problem(409, '这个选项已过期，请重新描述你的请求。');
          }
          input = {
            intent: 'reinterpret',
            originalText: choice.originalText,
            ...(action.forced_intent ? { forced_intent: action.forced_intent } : { forced_mode: action.forced_mode })
          };
        }
        const draftBefore = structuredClone(session.taskDraft ?? session.draft ?? {});
        const replaySession = structuredClone(session);
        const previousPending = session.pending && structuredClone(session.pending);
        const userAction = action;
        const workingCheck = !signal?.aborted && userAction?.type !== 'confirm'
          ? reconcileWorkingState(session, catalog)
          : { demoted: false, state: getWorkingStateView(session).state, archivedRecord: null };
        let matched = !signal?.aborted && !userAction && typeof text === 'string' && session.pending?.state === 'proposed'
          ? matchPendingCardCommand(text, session.pending)
          : null;
        let confirmAction = userAction?.type === 'confirm'
          ? userAction
          : (matched?.kind === 'confirm' ? matched.action : null);
        if (matched?.kind === 'confirm' && session.pending?.mayPreempt === true
          && confirmAction.choice === 'interrupt'
          && Array.isArray(session.pending.options)
          && !session.pending.options.some(option => option?.choice === 'interrupt')
          && session.pending.options.some(option => option?.choice === 'submit')) {
          confirmAction = { ...confirmAction, choice: 'submit' };
        }
        let isConfirm = Boolean(confirmAction);
        let clarifyPreempt = matched?.kind === 'clarify_preempt';
        if (matched?.kind === 'confirm') {
          if (confirmingChats.has(id)) throw problem(409, '上一条还在处理中。');
          confirmingChats.add(id);
          lockedConfirmChat = true;
        }
        if (confirmAction) {
          checkConfirmation(session, confirmAction);
          if (!knownDevice(session.pending.deviceId) && confirmAction.choice !== 'dismiss') {
            throw problem(409, '卡片所选设备已不在配置中，请重新选择。');
          }
          if (session.pending.kind !== 'schedule' && !['dismiss', 'edit', 'refresh'].includes(confirmAction.choice)) {
            if (!deviceLock.tryAcquire(session.pending.deviceId)) {
              throw problem(409, '该设备正在处理另一条操作，请稍后重新确认。');
            }
            lockedDevice = session.pending.deviceId;
          }
        }
        if (userAction?.type === 'abandon_operation' && (session.phase !== 'draft'
          || session.pending?.state === 'proposed' || session.operation?.confirmationId !== userAction.id
          || session.operation.abandoned || session.operation.draftVersion !== (session.draftVersion ?? 0)
          || !['cancel_not_confirmed', 'submit_failed', 'cancelling_previous', 'submitting_new'].includes(session.operation.state))) {
          throw problem(409, '本次操作已变化，请重新查看会话。');
        }
        const conversational = (!userAction && !matched) || userAction?.type === 'choose_interpretation';
        const rawHistory = conversational ? await store.history(id, 80) : [];
        let history = conversational && !contextAssembler ? recentContext(rawHistory) : [];
        let chatSummary = '';
        let taskMemories = [];
        let recalledChunks = [];
        let archivedDrafts = [];
        let recentMessagesForSummary = rawHistory;
        const turnCatalog = await loadCatalog();
        if (signal?.aborted) {
          if (lockedDevice) {
            deviceLock.release(lockedDevice);
            lockedDevice = null;
          }
          if (lockedConfirmChat) {
            confirmingChats.delete(id);
            lockedConfirmChat = false;
          }
          confirmAction = null;
          isConfirm = false;
          clarifyPreempt = false;
          matched = null;
        }
        const confirmTurn = isConfirm ? { text, turnId, action: userAction, uiScopeArea, userMessageId: null } : null;
        let userMessageId = null;
        if (!isConfirm) {
          const started = await store.beginTurn(id, text, turnId, userAction, uiScopeArea);
          if (started.existing) return replay(started.existing);
          userMessageId = started.userMessageId;
        }

        session.title ??= text.slice(0, 28);
        const evidence = [];
        const trace = (event, detail) => evidence.push({ event, detail });
        if (workingCheck.demoted) {
          trace('working_state_demoted', {
            reason: workingCheck.reason,
            state: workingCheck.state,
            archivedId: workingCheck.archivedRecord?.id ?? null
          });
        }
        if (!signal?.aborted && conversational && contextAssembler) {
          const assembled = await contextAssembler.assemble({
            chatId: id,
            text,
            messages: rawHistory,
            session,
            activeTasks: session.tasks,
            beforeMsgId: userMessageId,
            signal
          });
          history = assembled.history;
          chatSummary = assembled.chatSummary;
          taskMemories = assembled.taskMemories;
          recalledChunks = assembled.recalledChunks;
          archivedDrafts = assembled.archivedDrafts ?? [];
          recentMessagesForSummary = assembled.history.length ? rawHistory.slice(-assembled.history.length) : [];
          trace('memory_context', assembled.stats);
        }
        if (!clarifyPreempt && !signal?.aborted) emitStage(confirmAction ? '正在处理所选操作' : '正在理解你的请求');
        const request = async (deviceId, name, data) => {
          if (!knownDevice(deviceId)) throw problem(400, '请选择已配置设备。');
          emitStage(stages[name]);
          try {
            const result = await deviceCall(deviceId, name, data);
            if (name === 'device_status') {
              const snapshot = adaptDeviceSnapshot(deviceId, result);
              const battery = triValue(snapshot.battery);
              const state = triValue(snapshot.state) ?? 'unknown';
              observedDevices.set(deviceId, {
                state,
                checkedAt: new Date().toISOString(),
                ...(Number.isFinite(battery) && battery >= 0 && battery <= 100 && { batteryPercent: battery })
              });
            }
            return result;
          } catch (error) {
            if (name === 'device_status') observedDevices.set(deviceId, { state: 'unknown', checkedAt: new Date().toISOString() });
            throw error;
          }
        };
        const toolsFor = (deviceId = session.deviceId) => taskTools(session, async (name, data) => {
          try { return await request(deviceId, name, data); }
          finally { if (name === 'create' || name === 'cancel') queries.invalidate(deviceId); }
        }, store, deviceId);
        const runConfirmationExecution = async (targetSession, action, turn) => {
          if (action && targetSession.pending?.kind === 'schedule') {
            const pending = checkConfirmation(targetSession, action);
            const activate = action.choice === 'activate_schedule';
            const checked = activate ? schedules.recheck(pending.schedule, turnCatalog) : {};
            const apply = activate && !checked.error && !checked.refresh ? db => schedules.activate(db, pending.schedule) : undefined;
            const claimed = { ...pending, state: apply ? 'confirmed' : 'rejected' };
            if (!await store.claimConfirmation({ ...targetSession, pending: claimed }, pending.id, apply, turn)) {
              throw problem(409, '定时规则卡片已失效，请重新确认。');
            }
            if (turn?.userMessageId) userMessageId = turn.userMessageId;
            targetSession.pending = null;
            if ((!activate || apply) && pending.scheduleDraftVersion === targetSession.scheduleDraftVersion) {
              targetSession.scheduleDraft = null;
              targetSession.taskDraft = null;
              targetSession.draft = {};
              targetSession.draftDeviceId = null;
              targetSession.draftSources = {};
              targetSession.locationChoice = null;
              targetSession.pendingRouteEdit = null;
            }
            return checked.refresh ? {
              text: '点位发生变化，请重新确认。',
              proposal: {
                kind: 'schedule',
                deviceId: pending.deviceId,
                groupId: pending.groupId,
                schedule: checked.refresh,
                details: checked.refresh.details,
                scheduleDraftVersion: pending.scheduleDraftVersion
              }
            } : { text: checked.error ?? (apply ? '已确认定时规则，可在定时任务页查看。' : '已取消本次定时规则提议。') };
          }
          const result = await executeConfirmation(targetSession, action, toolsFor(targetSession.pending.deviceId), store, turnCatalog, turn);
          if (turn?.userMessageId) userMessageId = turn.userMessageId;
          return result;
        };
        let reply;
        try {
          if (signal?.aborted) {
            throw signal.reason ?? Object.assign(new Error('请求已取消。'), { code: 'REQUEST_CANCELLED' });
          }
          if (confirmAction) {
            reply = await runConfirmationExecution(session, confirmAction, confirmTurn);
          } else if (userAction?.type === 'abandon_operation') {
            session.operation.abandoned = true;
            reply = { text: '已放弃本次下发，草稿已保留。' };
          } else if (clarifyPreempt) {
            reply = { text: matched.reply, readonly: true };
          } else {
            reply = await abortable(() => runTurn({
              session, text, history, input, signal, catalog: turnCatalog, messageId: userMessageId, uiScopeArea: uiScopeArea ?? undefined, trace,
              onThinkingStep: sink.thinkingStep,
              onThinkingDelta: sink.thinkingDelta,
              onAnswerDelta: sink.answerDelta,
              ...(chatSummary ? { chatSummary } : {}),
              ...(taskMemories.length ? { taskMemories } : {}),
              ...(recalledChunks.length ? { recalledChunks } : {}),
              ...(archivedDrafts.length ? { archivedDrafts } : {}),
              ...(memoryStore ? { memoryStore } : {}),
              queryFocus: queryFocus.get(id), setQueryFocus: deviceId => queryFocus.set(id, deviceId),
              deviceContext: {
                defaultDeviceId: session.deviceId,
                devices: catalog.devices.map(({ id: devId, name }) => ({
                  id: devId, name, lastStatus: observedDevices.get(devId) ?? { state: 'unknown', checkedAt: null }
                }))
              },
              recall: async ({ query, sourceField }) => {
                const sources = session.draftSources ?? {};
                const sourceId = Object.hasOwn(sources, sourceField) ? sources[sourceField] : null;
                if (!sourceId && !query) return [];
                if (memoryRecall?.searchHistory) {
                  const found = await memoryRecall.searchHistory({
                    chatId: id,
                    query: query ?? '',
                    beforeMsgId: userMessageId,
                    sourceId,
                    signal
                  });
                  if (found?.length) return found;
                }
                return store.recall ? store.recall(id, query, userMessageId, sourceId) : [];
              },
              tools: {
                resolve_location: (query, scope) => resolveLocation(query, turnCatalog.points, scope),
                ...(store.readQueryTasks && { readQueryTasks: ids => store.readQueryTasks(id, ids) }),
                ...(store.readDeviceTaskMatches && { readDeviceTaskMatches: (deviceId, runIds) => store.readDeviceTaskMatches(deviceId, runIds) }),
                ...(schedules?.matchRuns && { readScheduleTaskMatches: (deviceId, runIds) => schedules.matchRuns(deviceId, runIds) }),
                readDeviceSnapshot: async deviceId => {
                  emitStage(stages.device_status);
                  const snapshot = await queries.read(deviceId, trace);
                  const battery = triValue(snapshot.battery);
                  observedDevices.set(deviceId, {
                    state: triValue(snapshot.state) ?? 'unknown',
                    checkedAt: snapshot.fetched_at,
                    ...(battery !== undefined && { batteryPercent: battery })
                  });
                  return snapshot;
                },
                ...(store.readQueryDrafts && { readQueryDrafts: () => store.readQueryDrafts(id) }),
                readTask: async (task, name, limit) => {
                  if (!['status', 'alarms', 'images'].includes(name) || !task.taskId) throw new Error('任务查询参数无效。');
                  const targetDeviceId = task.deviceId ?? session.deviceId;
                  const count = Number.isInteger(limit) && limit >= 1 ? Math.min(limit, 50) : 1;
                  const report = await request(targetDeviceId, name,
                    { taskId: task.taskId, ...(name !== 'alarms' && { limit: count }) });
                  if (report && !report.unconfirmed && task.scheduleId && name === 'status' && schedules?.syncDailyExecutions) {
                    const entries = Array.isArray(report.executions) ? report.executions : [report];
                    trackBackground(() => schedules.syncDailyExecutions(task.scheduleId, task.taskId, entries));
                  }
                  if (report && !report.unconfirmed) {
                    const hasObservableStatus = typeof report.status === 'string' && observableTaskStatuses.has(report.status);
                    trackBackground(async () => {
                      let observed = false;
                      if (hasObservableStatus && typeof store.observeTask === 'function') {
                        const updated = await store.observeTask(targetDeviceId, task.taskId, {
                          status: report.status,
                          ...(typeof report.reason === 'string' && { reason: report.reason }),
                          ...(name === 'status' && Array.isArray(report.results) && { results: report.results })
                        });
                        observed = Boolean(updated);
                      }
                      if (task.id) {
                        if (typeof store.recordTaskReport === 'function') {
                          await store.recordTaskReport({ ...task, chatId: task.chatId ?? id }, name, report,
                            { skipStatusChunk: observed });
                        } else if (memoryStore?.getTaskMemory && memoryStore?.upsertTaskMemory) {
                          const existing = await memoryStore.getTaskMemory(task.id);
                          const base = existing?.memory ?? createTaskMemoryRecord({ ...task, chatId: task.chatId ?? id });
                          const next = mergeTaskReport(base, name, report);
                          await memoryStore.upsertTaskMemory(task.id, task.chatId ?? id, next);
                        }
                      }
                    });
                  }
                  return report;
                },
                deviceStatus: (deviceId = session.deviceId) => request(deviceId, 'device_status'),
                deviceAlarms: deviceId => request(deviceId, 'device_alarms')
              }
            }), signal);
            if (signal?.aborted) throw signal.reason;
            if (reply?.cardDecision) {
              const decision = reply.cardDecision;
              const decisionMeta = {
                ...(reply.model && { model: reply.model }),
                ...(Array.isArray(reply.thinkingSteps) && reply.thinkingSteps.length ? { thinkingSteps: reply.thinkingSteps } : {})
              };
              const freshSession = await loadSession(id);
              if (signal?.aborted) throw signal.reason;
              const activePending = freshSession.pending;
              if (!activePending || activePending.state !== 'proposed' || activePending.id !== decision.cardId) {
                reply = { text: '这张确认卡片已失效或已处理，请核对当前任务状态。', readonly: true, ...decisionMeta };
              } else if (!Number.isFinite(activePending.expiresAt) || activePending.expiresAt <= Date.now()) {
                reply = { text: '这张确认卡片已过期，请重新核对任务后再确认。', readonly: true, ...decisionMeta };
              } else if (decision.choice === 'clarify_preempt' || (activePending.mayPreempt === true && decision.choice === 'submit')) {
                clarifyPreempt = true;
                reply = { text: PREEMPT_CLARIFY_REPLY, readonly: true, ...decisionMeta };
              } else {
                let effectiveChoice = decision.choice;
                if (activePending.mayPreempt === true
                  && effectiveChoice === 'interrupt'
                  && Array.isArray(activePending.options)
                  && !activePending.options.some(option => option?.choice === 'interrupt')
                  && activePending.options.some(option => option?.choice === 'submit')) {
                  effectiveChoice = 'submit';
                }
                const llmAction = {
                  type: 'confirm',
                  id: activePending.id,
                  choice: effectiveChoice,
                  draft_id: activePending.draftId ?? null,
                  draft_version: activePending.draftVersion ?? 0
                };
                let guardError = null;
                try {
                  checkConfirmation(freshSession, llmAction);
                  if (!knownDevice(activePending.deviceId) && llmAction.choice !== 'dismiss') {
                    guardError = '卡片所选设备已不在配置中，请重新选择。';
                  }
                } catch (err) {
                  guardError = err?.message ?? '当前卡片不支持这项操作，请重新核对。';
                }
                if (guardError) {
                  reply = { text: guardError, readonly: true, ...decisionMeta };
                } else if (confirmingChats.has(id)) {
                  reply = { text: '上一条确认操作正在处理中，请稍候查看结果。', readonly: true, ...decisionMeta };
                } else {
                  confirmingChats.add(id);
                  lockedConfirmChat = true;
                  const needsDeviceLock = activePending.kind !== 'schedule'
                    && !['dismiss', 'edit', 'refresh'].includes(llmAction.choice);
                  if (needsDeviceLock && !deviceLock.tryAcquire(activePending.deviceId)) {
                    confirmingChats.delete(id);
                    lockedConfirmChat = false;
                    reply = { text: '该设备正在处理另一条操作，请稍后重新确认。', readonly: true, ...decisionMeta };
                  } else {
                    if (needsDeviceLock) lockedDevice = activePending.deviceId;
                    Object.assign(session, freshSession);
                    confirmAction = llmAction;
                    isConfirm = true;
                    emitStage('正在处理所选操作');
                    try {
                      const execReply = await runConfirmationExecution(session, confirmAction, null);
                      reply = { ...decisionMeta, ...execReply };
                    } catch (err) {
                      if (err?.status !== 409) throw err;
                      confirmAction = null;
                      isConfirm = false;
                      reply = { text: err.message || '这张确认卡片已失效，请重新核对。', readonly: true, ...decisionMeta };
                    }
                  }
                }
              }
            }
          }
        } catch (error) {
          if (error?.status === 409) throw error;
          if (signal?.aborted) {
            clarifyPreempt = false;
            matched = null;
          }
          console.error('Conversation turn failed:', id, error?.code ?? error?.name);
          reply = {
            requestFailed: signal?.reason?.code !== 'REQUEST_CANCELLED',
            requestCancelled: signal?.reason?.code === 'REQUEST_CANCELLED',
            readonly: !isConfirm,
            text: signal?.aborted ? (signal.reason?.message ?? error?.message ?? '请求已取消。') : session.phase === 'dispatch_unknown'
              ? '下发未取得明确回执，任务状态未知，请先核实设备记录。'
              : isDeviceError(error) ? error.message : '本轮处理失败，请查看会话记录后重试。'
          };
        }
        if (isConfirm && !userMessageId) {
          userMessageId = confirmTurn?.userMessageId ?? null;
          if (!userMessageId) {
            const started = await store.beginTurn(id, text, turnId, userAction, uiScopeArea);
            if (started.existing) return replay(started.existing);
            userMessageId = started.userMessageId;
          }
        }
        let { proposal, clarification, readonly, streamed, ...message } = reply;
        if (workingCheck.demoted && !signal?.aborted) {
          readonly = false;
        }
        if (Array.isArray(message.thinkingSteps) && message.thinkingSteps.length === 0) {
          delete message.thinkingSteps;
        }
        if (!isConfirm && !readonly) {
          const current = await loadSession(id);
          if (!isDeepStrictEqual(baseDraft, draftToken(current))) {
            proposal = null;
            readonly = true;
            message = {
              text: baseDraft.id && !current.taskDraft ? '该任务已下发，未做修改。'
                : '任务内容在你发出消息后发生了变化，请重新说明修改内容。'
            };
            trace('draft_conflict', { baseDraft, current: draftToken(current) });
          }
        }
        if (message.clarificationChoice) message.clarificationChoice = { ...message.clarificationChoice, id: randomUUID() };
        if (proposal) {
          await issueConfirmation(session, proposal, toolsFor(proposal.deviceId), turnCatalog);
          const { id: cardId, kind, deviceId, details, taskId, localTaskId, createdAt, expiresAt, groupId, hint, crossDeviceHint, options, mayPreempt, device_state_at_confirm, draftId, draftVersion } = session.pending;
          syncWorkingState(session, 'PROPOSAL_ISSUED', {
            draftId: draftId ?? session.taskDraft?.draft_id ?? null,
            cardId,
            cardExpiresAt: expiresAt,
            now: createdAt
          });
          message.card = {
            id: cardId, kind, deviceId, details, taskId, localTaskId, createdAt, expiresAt, groupId, hint, crossDeviceHint, options, mayPreempt, device_state_at_confirm,
            draftId, draftVersion, draft_id: draftId ?? null, draft_version: draftVersion
          };
        } else if (isConfirm && !signal?.aborted) {
          if (confirmAction?.choice === 'edit') {
            syncWorkingState(session, 'DRAFT_UPDATED', { draftId: session.taskDraft?.draft_id ?? null });
          } else if (confirmAction?.choice === 'dismiss') {
            syncWorkingState(session, 'DISMISSED');
          } else {
            syncWorkingState(session, 'CONFIRMED');
          }
        } else if (!readonly && !signal?.aborted && session.taskDraft && !session.pending) {
          const currentView = getWorkingStateView(session);
          if (currentView.state !== 'suspended') {
            syncWorkingState(session, 'DRAFT_UPDATED', { draftId: session.taskDraft.draft_id ?? null });
          }
        }
        trace('draft_change', { before: draftBefore, after: structuredClone(session.taskDraft ?? session.draft ?? {}) });
        if (clarification || proposal) session.clarification = clarification ?? null;
        const debugRoute = evidence.findLast(item => item.event === 'intent_route')?.detail;
        const fallback = evidence.findLast(item => item.event === 'fallback')?.detail;
        const fallbackReason = fallback?.reason ?? message.fallback_reason ?? null;
        const retried = evidence.some(item => item.event === 'model_retry');
        message.debug = {
          intent: clarifyPreempt ? 'clarify_preempt' : (debugRoute?.intent ?? confirmAction?.type ?? userAction?.type ?? 'unknown'),
          source: debugRoute?.source ?? (userAction ? 'structured_action' : matched ? 'voice_card_command' : 'model'),
          fallback_reason: fallbackReason,
          retried,
          model_id: evidence.findLast(item => item.event === 'model_metadata')?.detail.modelId ?? null
        };
        let assistantMessageId;
        try {
          assistantMessageId = await store.commitReply(session, message, turnId, confirmAction ? confirmAction.id : null,
            userAction?.type === 'replace_location' && message.card ? userAction.id : null, {
              readonly,
              ...(!isConfirm && !readonly && { baseDraft }),
              supersededId: previousPending?.state === 'proposed' && !proposal
                && (session.pending?.id !== previousPending.id || session.pending?.state !== 'proposed') ? previousPending.id : null
            });
        } catch (error) {
          if (error.code !== 'DRAFT_VERSION_CONFLICT') throw error;
          const current = await loadSession(id);
          const ended = baseDraft.id && !current.taskDraft;
          message = { text: ended ? '该任务已下发，未做修改。' : error.message, debug: message.debug };
          assistantMessageId = await store.commitReply(current, message, turnId, null, null, { readonly: true });
          trace('draft_conflict', { baseDraft, current: current.draftBase });
        }
        const loopStats = evidence.findLast(item => item.event === 'agent_loop' || item.event === 'loop_stats')?.detail ?? null;
        metrics?.recordAgentTurn({
          steps: loopStats?.steps ?? 1,
          path: loopStats?.mode === 'slow' ? 'slow' : 'fast',
          fallback: Boolean(fallbackReason),
          fallbackReason: fallbackReason ?? undefined,
          retried,
          tools: Array.isArray(loopStats?.toolNames) ? loopStats.toolNames : undefined,
          toolCalls: loopStats?.toolCalls ?? 0,
          cancelled: Boolean(message.requestCancelled),
          ok: !message.requestFailed && !message.requestCancelled,
          latencyMs: Date.now() - startedAt
        });
        if (conversational && (memoryStore || summarizer)) {
          const postTurnRecent = [
            ...recentMessagesForSummary,
            ...(userMessageId != null ? [{ id: userMessageId, role: 'user', text }] : []),
            ...(assistantMessageId != null ? [{ id: assistantMessageId, role: 'assistant', text: message.text }] : [])
          ];
          trackBackground(async () => {
            if (memoryStore?.appendMemoryChunk) {
              if (workingCheck.demoted && workingCheck.archivedRecord?.summary) {
                await memoryStore.appendMemoryChunk(id, {
                  source: 'draft_archive',
                  sourceMsgId: userMessageId ?? null,
                  text: `已归档草稿（${workingCheck.reason === 'card_expired' ? '确认卡过期' : '闲置超时'}）：${workingCheck.archivedRecord.summary}`
                });
              }
              const chunkText = formatTurnChunk({ userText: text, assistantText: message.text });
              if (chunkText) {
                await memoryStore.appendMemoryChunk(id, {
                  source: 'turn',
                  sourceMsgId: assistantMessageId ?? userMessageId ?? null,
                  text: chunkText
                });
              }
            }
            if (summarizer?.maybeSummarize) {
              await summarizer.maybeSummarize({
                chatId: id,
                recentMessages: postTurnRecent
              });
            }
          });
        }
        const slimReplaySession = replaySession && {
          id: replaySession.id, deviceId: replaySession.deviceId, phase: replaySession.phase,
          draft: replaySession.draft, taskDraft: replaySession.taskDraft, draftDeviceId: replaySession.draftDeviceId,
          draftVersion: replaySession.draftVersion, scheduleDraft: replaySession.scheduleDraft,
          pending: replaySession.pending, clarification: replaySession.clarification, fallback: replaySession.fallback
        };
        void Promise.resolve().then(() => queryLog({
          event: 'inspection_turn', chatId: id, turnId, deviceId: session.deviceId,
          userMessageId, assistantMessageId, text, action: confirmAction ?? userAction, evidence, reply: message.text,
          replaySession: slimReplaySession, replayCatalog: turnCatalog,
          cardEvents: [
            ...(previousPending?.state === 'proposed' && !isConfirm
              && (session.pending?.id !== previousPending.id || session.pending?.state === 'superseded')
              ? [{ card_id: previousPending.id, event: 'superseded' }] : []),
            ...(message.card ? [{ card_id: message.card.id, event: 'created' }] : []),
            ...(isConfirm ? [{ card_id: confirmAction.id, event: ['dismiss', 'edit'].includes(confirmAction.choice) ? 'rejected' : 'confirmed' }] : [])
          ],
          modelId: evidence.findLast(item => item.event === 'model_metadata')?.detail.modelId ?? null
        })).catch(() => console.error('Inspection turn log failed'));
        return { session: await loadSession(id), reply: message, userMessageId, assistantMessageId };
      } finally {
        if (lockedDevice) deviceLock.release(lockedDevice);
        if (lockedConfirmChat) confirmingChats.delete(id);
        busy.delete(id);
        active.delete(lifetime);
        complete();
      }
    }
  };
  return api;
}

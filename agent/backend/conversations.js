import { ensureTaskDraft, materializeDraftRoute } from '../core/task-draft.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { taskTools } from './task-tools.js';
import { DeviceError } from './device.js';
import { checkConfirmation, executeConfirmation, issueConfirmation, problem } from './operations.js';
import { recentContext } from './context.js';
import { availablePoints, resolveLocation } from '../core/location-resolver.js';
import { migrateRoute } from '../core/route-selector.js';
import { readQueries, validateQueries } from '../core/readonly-query.js';
import { createDeviceQueryService } from './device-query-service.js';
import { adaptDeviceSnapshot, triValue } from '../core/device-snapshot.js';
import { createRequestManager } from './request-manager.js';

const stages = {
  device_status: '正在查询设备状态', device_alarms: '正在查询设备告警', create: '正在提交巡检任务',
  interrupt: '正在等待打断回执', status: '正在查询任务进度',
  cancel: '正在等待取消回执', alarms: '正在查询任务告警', images: '正在获取巡检图片'
};


const pageSize = 40;
const taskPageSize = 50;
const draftToken = session => session.draftBase ?? {
  id: session.taskDraft?.draft_id ?? null, version: session.draftVersion ?? session.taskDraft?.version ?? 0,
  pendingId: session.pending?.id ?? null, pendingState: session.pending?.state ?? null, operation: session.operation ?? null
};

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

export function createConversations({ store, device, runTurn, catalog, loadCatalog = () => catalog, mode, modelName, schedules,
  queryLog = event => console.info(JSON.stringify(event)), deviceQueryConfig, requestConfig }) {
  const busyChats = new Set();
  const confirmingChats = new Set();
  const confirmationRequests = new Map();
  const requests = createRequestManager(store, requestConfig);
  const busyDevices = new Set();
  const active = new Set();
  const observedDevices = new Map();
  const queryFocus = new Map();
  const deviceQueries = createDeviceQueryService(device, deviceQueryConfig);
  const knownDevice = id => catalog.devices.some(device => device.id === id);
  async function get(id) {
    const session = await store.get(id);
    if (!session) throw problem(404, '会话不存在。');
    session.draft = migrateRoute(session.draft ?? {});
    const savedRoute = session.taskDraft?.slots.route.value;
    const routeCatalog = (savedRoute?.selectors || (!session.taskDraft && session.draft.route)) ? await loadCatalog() : catalog;
    if (!session.taskDraft && (session.draftDeviceId || Object.keys(session.draft).length)) {
      session.taskDraft = ensureTaskDraft(structuredClone(session), routeCatalog);
    }
    materializeDraftRoute(session, routeCatalog);
    session.request = requests.state(id) ?? await store.requestState?.(id) ?? null;
    if (session.taskDraft?.status === 'awaiting_confirmation' && session.pending?.expiresAt <= Date.now()) {
      session.taskDraft.status = 'expired';
      delete session.taskDraft.pending_change;
    }
    return session;
  }

  async function closeChat(id, archive) {
    if (busyChats.has(id)) throw problem(409, '本会话正在处理消息，请稍后再试。');
    busyChats.add(id);
    try {
      const session = await get(id);
      if (archive) {
        if (!await store.archive(id)) throw problem(409, '会话状态已变化，请刷新后重试。');
      } else {
        if (!session.canDelete) {
          throw problem(409, '只有草稿会话或所有任务均已结束的会话可以删除。');
        }
        if (!await store.remove(id)) throw problem(409, '会话状态已变化，请刷新后重试。');
        queryFocus.delete(id);
      }
    } finally {
      busyChats.delete(id);
    }
  }

  const api = {
    responseTimeoutMs: (requestConfig?.timeoutMs ?? 60000) + 5000,
    invalidateDeviceQueries: id => deviceQueries.invalidate(id),
    async deviceOverview(deviceId) {
      if (!knownDevice(deviceId)) throw problem(400, '请选择已配置设备。');
      const evidence = [];
      const trace = (event, detail) => evidence.push({ event, detail });
      const response = await readQueries([{ subject: 'device', ref: { kind: 'none' }, attributes: ['status', 'current_task'] }], {
        session: { deviceId }, catalog, trace, zone: schedules?.siteTimeZone, tools: {
          readDeviceSnapshot: id => deviceQueries.read(id, trace),
          ...(store.readDeviceTaskMatches && { readDeviceTaskMatches: (id, runs) => store.readDeviceTaskMatches(id, runs) }),
          ...(schedules?.matchRuns && { readScheduleTaskMatches: (id, runs) => schedules.matchRuns(id, runs) })
        }
      });
      try { queryLog({ event: 'inspection_device_overview', deviceId, evidence, reply: response.text }); }
      catch { console.error('Inspection overview log failed'); }
      return { text: response.text };
    },
    drain: () => Promise.all([requests.drain(), ...active]),
    async list(archived = false) {
      const [current, chats] = await Promise.all([loadCatalog(), store.list(archived)]);
      await Promise.all(chats.map(async chat => { chat.request = requests.state(chat.id) ?? await store.requestState?.(chat.id) ?? null; }));
      return { catalog: { ...current, points: availablePoints(current.points) }, chats, mode, modelName };
    },
    async create(deviceId) {
      if (!knownDevice(deviceId)) throw problem(400, '请选择已配置设备。');
      const session = { id: randomUUID(), deviceId, phase: 'draft', draft: {} };
      await store.create(session);
      return session;
    },
    remove: id => closeChat(id, false),
    archive: id => closeChat(id, true),
    taskEventStore: store,
    async read(id, before, resetFocus = false) {
      if (before !== null && (!/^\d{1,19}$/.test(before) || BigInt(before) > 9223372036854775807n)) {
        throw problem(400, '历史消息游标无效。');
      }
      const session = await get(id);
      if (resetFocus) queryFocus.delete(id);
      const messages = await store.history(id, pageSize + 1, before);
      const hasMore = messages.length > pageSize;
      if (hasMore) messages.shift();
      return { session, messages, before: hasMore ? messages[0].id : null };
    },
    async tasks(deviceId, pageOffset = null) {
      if (!knownDevice(deviceId)) throw problem(400, '请选择已配置设备。');
      if (pageOffset !== null && !/^\d{1,12}$/.test(pageOffset)) throw problem(400, '任务列表页码无效。');
      const offset = Number(pageOffset ?? 0);
      const tasks = await store.listTasks(deviceId, taskPageSize + 1, offset);
      const nextOffset = tasks.length > taskPageSize ? offset + taskPageSize : null;
      return { tasks: tasks.slice(0, taskPageSize), nextOffset };
    },
    async cancelRequest(id, clientRequestId) {
      await get(id);
      if (typeof clientRequestId !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(clientRequestId)) throw problem(400, '消息请求标识无效。');
      const cancelled = await requests.cancel(id, clientRequestId);
      return { cancelled, session: await get(id) };
    },
    async send(id, body, progress = () => {}) {
      const turnId = body.client_request_id ?? body.turnId ?? randomUUID();
      if (body.client_request_id != null && body.turnId != null && body.client_request_id !== body.turnId) {
        throw problem(400, '消息请求标识不一致。');
      }
      if (typeof turnId !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(turnId)) throw problem(400, '消息请求标识无效。');
      const payload = JSON.stringify({ ...body, client_request_id: undefined, turnId: undefined });
      const operation = signal => api.performSend(id, { ...body, turnId }, progress, signal);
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
      await get(id);
      return requests.submit(id, turnId, payload, operation, progress);
    },
    async performSend(id, body, progress, signal) {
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
      try {
        const session = await get(id);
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
          input = { intent: 'reinterpret', originalText: choice.originalText,
            ...(action.forced_intent ? { forced_intent: action.forced_intent } : { forced_mode: action.forced_mode }) };
        }
        const draftBefore = structuredClone(session.taskDraft ?? session.draft ?? {});
        const replaySession = structuredClone(session);
        const previousPending = session.pending && structuredClone(session.pending);
        if (action?.type === 'confirm') {
          checkConfirmation(session, action);
          if (!knownDevice(session.pending.deviceId) && action.choice !== 'dismiss') {
            throw problem(409, '卡片所选设备已不在配置中，请重新选择。');
          }
          if (session.pending.kind !== 'schedule' && !['dismiss', 'edit', 'refresh'].includes(action.choice)) {
            if (busyDevices.has(session.pending.deviceId)) throw problem(409, '该设备正在处理另一条操作，请稍后重新确认。');
            lockedDevice = session.pending.deviceId;
            busyDevices.add(lockedDevice);
          }
        }
        if (action?.type === 'abandon_operation' && (session.phase !== 'draft'
          || session.pending?.state === 'proposed' || session.operation?.confirmationId !== action.id
          || session.operation.abandoned || session.operation.draftVersion !== (session.draftVersion ?? 0)
          || !['cancel_not_confirmed', 'submit_failed', 'cancelling_previous', 'submitting_new'].includes(session.operation.state))) {
          throw problem(409, '本次操作已变化，请重新查看会话。');
        }
        const history = !action || action.type === 'choose_interpretation' ? recentContext(await store.history(id, 80)) : [];
        const turnCatalog = await loadCatalog();
        const { userMessageId, existing } = await store.beginTurn(id, text, turnId, action, uiScopeArea);
        if (existing) return replay(existing);

        session.title ??= text.slice(0, 28);
        const evidence = [];
        const trace = (event, detail) => evidence.push({ event, detail });
        progress(action ? '正在处理所选操作' : '正在理解你的请求');
        const request = async (deviceId, name, data) => {
          if (!knownDevice(deviceId)) throw problem(400, '请选择已配置设备。');
          progress(stages[name]);
          try {
            const result = await device(deviceId, name, data);
            if (name === 'device_status') {
              const snapshot = adaptDeviceSnapshot(deviceId, result);
              const battery = triValue(snapshot.battery);
              const state = triValue(snapshot.state) ?? 'unknown';
              observedDevices.set(deviceId, { state, checkedAt: new Date().toISOString(),
                ...(Number.isFinite(battery) && battery >= 0 && battery <= 100 && { batteryPercent: battery }) });
            }
            return result;
          } catch (error) {
            if (name === 'device_status') observedDevices.set(deviceId, { state: 'unknown', checkedAt: new Date().toISOString() });
            throw error;
          }
        };
        const toolsFor = (deviceId = session.deviceId) => taskTools(session, async (name, data) => {
          try { return await request(deviceId, name, data); }
          finally { if (name === 'create' || name === 'cancel') deviceQueries.invalidate(deviceId); }
        }, store, deviceId);
        let reply;
        try {
          if (action?.type === 'confirm' && session.pending?.kind === 'schedule') {
            const pending = checkConfirmation(session, action);
            const activate = action.choice === 'activate_schedule';
            const checked = activate ? schedules.recheck(pending.schedule, turnCatalog) : {};
            const apply = activate && !checked.error && !checked.refresh ? db => schedules.activate(db, pending.schedule) : undefined;
            const claimed = { ...pending, state: apply ? 'confirmed' : 'rejected' };
            if (!await store.claimConfirmation({ ...session, pending: claimed }, pending.id, apply)) {
              throw problem(409, '定时规则卡片已失效，请重新确认。');
            }
            session.pending = null;
            if (apply && pending.scheduleDraftVersion === session.scheduleDraftVersion) {
              session.scheduleDraft = null;
              session.taskDraft = null;
              session.draft = {};
              delete session.draftDeviceId;
            }
            reply = checked.refresh ? { text: '点位发生变化，请重新确认。', proposal: {
              kind: 'schedule', deviceId: pending.deviceId, groupId: pending.groupId, schedule: checked.refresh,
              details: checked.refresh.details, scheduleDraftVersion: pending.scheduleDraftVersion
            } } : { text: checked.error ?? (apply ? '已确认定时规则，可在定时任务页查看。' : '已取消本次定时规则提议。') };
          } else if (action?.type === 'confirm') {
            reply = await executeConfirmation(session, action, toolsFor(session.pending.deviceId), store, turnCatalog);
          } else if (action?.type === 'abandon_operation') {
            session.operation.abandoned = true;
            reply = { text: '已放弃本次下发，草稿已保留。' };
          } else {
            reply = await abortable(() => runTurn({
              session, text, history, input, signal, catalog: turnCatalog, messageId: userMessageId, uiScopeArea: uiScopeArea ?? undefined, trace,
              queryFocus: queryFocus.get(id), setQueryFocus: deviceId => queryFocus.set(id, deviceId),
              deviceContext: { defaultDeviceId: session.deviceId, devices: catalog.devices.map(({ id, name }) => ({
                id, name, lastStatus: observedDevices.get(id) ?? { state: 'unknown', checkedAt: null }
              })) },
              recall: ({ query, sourceField }) => {
                const sources = session.draftSources ?? {};
                const sourceId = Object.hasOwn(sources, sourceField) ? sources[sourceField] : null;
                return sourceId || query ? store.recall(id, query, userMessageId, sourceId) : [];
              },
              tools: {
                resolve_location: (query, scope) => resolveLocation(query, turnCatalog.points, scope),
                ...(store.readQueryTasks && { readQueryTasks: ids => store.readQueryTasks(id, ids) }),
                ...(store.readDeviceTaskMatches && { readDeviceTaskMatches: (deviceId, runIds) => store.readDeviceTaskMatches(deviceId, runIds) }),
                ...(schedules?.matchRuns && { readScheduleTaskMatches: (deviceId, runIds) => schedules.matchRuns(deviceId, runIds) }),
                readDeviceSnapshot: async deviceId => {
                  progress(stages.device_status);
                  const snapshot = await deviceQueries.read(deviceId, trace);
                  const battery = triValue(snapshot.battery);
                  observedDevices.set(deviceId, { state: triValue(snapshot.state) ?? 'unknown', checkedAt: snapshot.fetched_at,
                    ...(battery !== undefined && { batteryPercent: battery }) });
                  return snapshot;
                },
                ...(store.readQueryDrafts && { readQueryDrafts: () => store.readQueryDrafts(id) }),
                readTask: (task, name, limit) => {
                  if (!['status', 'alarms', 'images'].includes(name) || !task.taskId) throw new Error('任务查询参数无效。');
                  return request(task.deviceId ?? session.deviceId, name,
                    { taskId: task.taskId, ...(name === 'images' && { limit: limit ?? 1 }) });
                },
                deviceStatus: (deviceId = session.deviceId) => request(deviceId, 'device_status'),
                deviceAlarms: deviceId => request(deviceId, 'device_alarms'),
              }
            }), signal);
            if (signal?.aborted) throw signal.reason;
          }
        } catch (error) {
          if (error.status === 409) throw error;
          console.error('Conversation turn failed:', id, error.code ?? error.name);
          reply = { requestFailed: signal?.reason?.code !== 'REQUEST_CANCELLED', requestCancelled: signal?.reason?.code === 'REQUEST_CANCELLED',
            readonly: !confirming, text: signal?.aborted ? signal.reason.message : session.phase === 'dispatch_unknown'
            ? '下发未取得明确回执，任务状态未知，请先核实设备记录。'
            : error instanceof DeviceError ? error.message : '本轮处理失败，请查看会话记录后重试。' };
        }
        let { proposal, clarification, readonly, ...message } = reply;
        if (!confirming && !readonly) {
          const current = await get(id);
          if (!isDeepStrictEqual(baseDraft, draftToken(current))) {
            proposal = null;
            readonly = true;
            message = { text: baseDraft.id && !current.taskDraft ? '该任务已下发，未做修改。'
              : '任务内容在你发出消息后发生了变化，请重新说明修改内容。' };
            trace('draft_conflict', { baseDraft, current: draftToken(current) });
          }
        }
        if (message.clarificationChoice) message.clarificationChoice = { ...message.clarificationChoice, id: randomUUID() };
        if (proposal) {
          await issueConfirmation(session, proposal, toolsFor(proposal.deviceId), turnCatalog);
          const { id, kind, deviceId, details, taskId, localTaskId, createdAt, expiresAt, groupId, hint, crossDeviceHint, options, mayPreempt, device_state_at_confirm, draftId, draftVersion } = session.pending;
          message.card = { id, kind, deviceId, details, taskId, localTaskId, createdAt, expiresAt, groupId, hint, crossDeviceHint, options, mayPreempt, device_state_at_confirm,
            draftId, draftVersion, draft_id: draftId ?? null, draft_version: draftVersion };
        }
        trace('draft_change', { before: draftBefore, after: structuredClone(session.taskDraft ?? session.draft ?? {}) });
        if (clarification || proposal) session.clarification = clarification ?? null;
        const debugRoute = evidence.findLast(item => item.event === 'intent_route')?.detail;
        const fallback = evidence.findLast(item => item.event === 'fallback')?.detail;
        message.debug = { intent: debugRoute?.intent ?? action?.type ?? 'unknown', source: debugRoute?.source ?? (action ? 'structured_action' : 'model'),
          fallback_reason: fallback?.reason ?? message.fallback_reason ?? null,
          retried: evidence.some(item => item.event === 'model_retry'),
          model_id: evidence.findLast(item => item.event === 'model_metadata')?.detail.modelId ?? null };
        let assistantMessageId;
        try {
          assistantMessageId = await store.commitReply(session, message, turnId, action?.type === 'confirm' ? action.id : null,
          action?.type === 'replace_location' && message.card ? action.id : null, { readonly, ...(!confirming && !readonly && { baseDraft }),
            supersededId: previousPending?.state === 'proposed' && !proposal
              && (session.pending?.id !== previousPending.id || session.pending?.state !== 'proposed') ? previousPending.id : null });
        } catch (error) {
          if (error.code !== 'DRAFT_VERSION_CONFLICT') throw error;
          const current = await get(id);
          const ended = baseDraft.id && !current.taskDraft;
          message = { text: ended ? '该任务已下发，未做修改。' : error.message, debug: message.debug };
          assistantMessageId = await store.commitReply(current, message, turnId, null, null, { readonly: true });
          trace('draft_conflict', { baseDraft, current: current.draftBase });
        }
        try { await queryLog({ event: 'inspection_turn', chatId: id, turnId, deviceId: session.deviceId,
          userMessageId, assistantMessageId, text, action, evidence, reply: message.text,
          replaySession, replayCatalog: turnCatalog, cardEvents: [
            ...(previousPending?.state === 'proposed' && !confirming
              && (session.pending?.id !== previousPending.id || session.pending?.state === 'superseded')
              ? [{ card_id: previousPending.id, event: 'superseded' }] : []),
            ...(message.card ? [{ card_id: message.card.id, event: 'created' }] : []),
            ...(confirming ? [{ card_id: action.id, event: ['dismiss', 'edit'].includes(action.choice) ? 'rejected' : 'confirmed' }] : [])
          ],
          modelId: evidence.findLast(item => item.event === 'model_metadata')?.detail.modelId ?? null }); }
        catch { console.error('Inspection turn log failed'); }
        return { session: await get(id), reply: message, userMessageId, assistantMessageId };
      } finally {
        if (lockedDevice) busyDevices.delete(lockedDevice);
        busy.delete(id);
        active.delete(lifetime);
        complete();
      }
    }
  };
  return api;
}

function turnInput(body) {
  if (body.action === undefined) {
    if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 1000) {
      throw problem(400, '请输入 1 至 1000 字。');
    }
    return { text: body.text };
  }
  const action = body.action;
  if (body.text !== undefined || !action || typeof action !== 'object' || Array.isArray(action)) {
    throw problem(400, '操作请求格式无效。');
  }
  switch (action.type) {
    case 'cancel_change':
    case 'fallback_choice': {
      const { draft_id, fallback_id, value } = action;
      const idValid = id => typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id);
      if (!(draft_id === null || idValid(draft_id))) break;
      if (action.type === 'fallback_choice' && (!idValid(fallback_id)
        || !['update', 'query', 'new', 'task', 'route', 'execute_at', 'target_device', 'priority'].includes(value))) break;
      const fields = { type: action.type, draft_id,
        ...(action.type === 'fallback_choice' && { fallback_id, value }) };
      return { action: fields, input: { ...fields, intent: action.type },
        text: action.type === 'cancel_change' ? '不改了' : '选择下一步操作' };
    }
    case 'route_edit_choice': {
      const { draft_id, pending_edit_id, value } = action;
      const validId = id => typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id);
      if (!(draft_id === null || validId(draft_id)) || !validId(pending_edit_id)
        || !(validId(value) || typeof value === 'string' && /^[\w-]{1,100}$/.test(value))) break;
      const fields = { type: action.type, draft_id, pending_edit_id, value };
      return { action: fields, input: { ...fields, intent: action.type }, text: '选择路线编辑选项' };
    }
    case 'device_status':
      return { action: { type: action.type }, text: '查看设备状态', input: { intent: 'device_status' } };
    case 'default_route':
    case 'draft_slot': {
      const { draft_id, target_device, slot, value } = action;
      if (!(draft_id === null || typeof draft_id === 'string' && /^[a-f0-9-]{36}$/i.test(draft_id))
        || !(target_device === null || typeof target_device === 'string' && target_device.length > 0 && target_device.length <= 100)) break;
      if (action.type === 'draft_slot' && (!draft_id || !['target_device', 'skill', 'route', 'execute_at', 'priority'].includes(slot)
        || value === undefined || JSON.stringify(value).length > 10000)) break;
      const fields = { type: action.type, draft_id, target_device, ...(action.type === 'draft_slot' && { slot, value }) };
      return { action: fields, text: action.type === 'default_route' ? '使用默认巡检路线' : '补充任务草稿',
        input: action.type === 'default_route'
          ? { intent: 'create', route: { selectors: [{ mode: 'default_route' }] }, timing: 'immediate',
            ...(target_device && { target_device: { id: target_device } }) }
          : { intent: 'draft_slot', draft_id, target_device, slot, value } };
    }
    case 'choose_interpretation': {
      const { id, forced_intent, forced_mode } = action;
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)
        || !(forced_mode === undefined && ['query', 'submit_task'].includes(forced_intent)
          || forced_intent === undefined && ['new', 'update'].includes(forced_mode))) break;
      return { action: { type: action.type, id, ...(forced_intent ? { forced_intent } : { forced_mode }) },
        text: forced_intent ? (forced_intent === 'query' ? '查询信息' : '下发任务') : (forced_mode === 'new' ? '新建任务' : '修改当前草稿') };
    }
    case 'review_draft':
      return { action: { type: action.type }, text: '核对当前草稿', input: { intent: 'review' } };
    case 'query_selection': {
      const { subject, id, attributes, deviceScope, current, limit } = action;
      if (!['task', 'draft', 'schedule'].includes(subject)
        || typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)
        || (current !== undefined && (current !== true || subject !== 'task'))
        || (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 50))) break;
      const queries = validateQueries([{ subject, ref: { kind: 'id', value: id }, attributes,
        ...(deviceScope && { device_scope: deviceScope }) }], true);
      if (!queries) break;
      const fields = { type: action.type, subject, id, attributes, ...(deviceScope && { deviceScope }), ...(current && { current }), ...(limit && { limit }) };
      return { action: fields, text: '查询所选对象', input: { intent: 'query', queries,
        queryContext: { currentChoice: current, limit } } };
    }
    case 'choose_location':
    case 'replace_location': {
      const { id, pointId, index } = action;
      const replacing = action.type === 'replace_location';
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || typeof pointId !== 'string' || !pointId.trim()
        || pointId.length > 100 || (replacing && (!Number.isSafeInteger(index) || index < 0))) break;
      const fields = { id, pointId, ...(replacing && { index }) };
      return { action: { type: action.type, ...fields }, text: replacing ? '更换巡检点位' : '选择巡检点位',
        input: { intent: action.type, ...fields } };
    }
    case 'select_area':
      if (typeof action.area === 'string' && action.area.trim() && action.area.length <= 100) {
        return { action: { type: action.type, area: action.area },
          text: '选择区域：' + action.area, input: { intent: 'set_scope' } };
      }
      break;
    case 'cancel_request':
    case 'task_result': {
      const intent = action.type === 'cancel_request' ? 'cancel' : action.intent;
      const labels = { cancel: '申请取消任务', status: '查询任务进度', alarms: '查询任务告警', images: '查看巡检图片' };
      const validId = typeof action.taskId === 'string' && /^[a-f0-9-]{36}$/.test(action.taskId);
      if ((action.type === 'cancel_request' ? action.taskId === undefined || validId : validId && ['status', 'alarms', 'images'].includes(intent))
        && (action.limit === undefined || (intent === 'images' && Number.isSafeInteger(action.limit) && action.limit >= 1 && action.limit <= 50))) {
        const { taskId, limit } = action;
        return { action: { type: action.type, intent, ...(taskId && { taskId }), ...(limit && { limit }) }, text: labels[intent],
          input: { intent, target: 'bound', selectedTaskId: taskId, limit } };
      }
      break;
    }
    case 'cancel_device_current': {
      const { deviceId } = action;
      if (deviceId !== undefined && (typeof deviceId !== 'string' || !deviceId.trim() || deviceId.length > 100)) break;
      return { action: { type: action.type, ...(deviceId && { deviceId }) }, text: '核对并取消设备正在运行的任务',
        input: { intent: 'cancel', target: 'current', ...(deviceId && { device: { scope: 'one', device_ids: [deviceId] } }) } };
    }
    case 'abandon_operation':
      if (typeof action.id === 'string' && /^[a-f0-9-]{36}$/.test(action.id)) {
        return { action: { type: action.type, id: action.id }, text: '放弃本次下发' };
      }
      break;
    case 'confirm': {
      const labels = { submit: '确认下发', interrupt: '确认打断并下发', refresh: '重新检查设备状态',
        cancel: '确认取消任务', dismiss: '取消本次下发', edit: '修改参数', activate_schedule: '确认定时规则' };
      if (typeof action.id === 'string' && /^[a-f0-9-]{36}$/.test(action.id)
        && typeof action.choice === 'string' && Object.hasOwn(labels, action.choice)
        && (action.draft_id === null || typeof action.draft_id === 'string' && /^[a-f0-9-]{36}$/i.test(action.draft_id))
        && Number.isSafeInteger(action.draft_version) && action.draft_version >= 0) {
        return { action: { type: action.type, id: action.id, choice: action.choice,
          draft_id: action.draft_id, draft_version: action.draft_version }, text: labels[action.choice] };
      }
      throw problem(409, '任务内容已更新，请重新确认。');
    }
  }
  throw problem(400, '不支持的操作。');
}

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

const stages = {
  device_status: '正在查询设备状态', device_alarms: '正在查询设备告警', create: '正在提交巡检任务',
  interrupt: '正在等待打断回执', status: '正在查询任务进度',
  cancel: '正在等待取消回执', alarms: '正在查询任务告警', images: '正在获取巡检图片'
};


const pageSize = 40;
const taskPageSize = 50;

export function createConversations({ store, device, runTurn, catalog, loadCatalog = () => catalog, mode, modelName, schedules,
  queryLog = event => console.info(JSON.stringify(event)), deviceQueryConfig }) {
  const busyChats = new Set();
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

  return {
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
    drain: () => Promise.all(active),
    async list(archived = false) {
      const [current, chats] = await Promise.all([loadCatalog(), store.list(archived)]);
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
    async send(id, body, progress) {
      const { action, input, text } = turnInput(body);
      const uiScopeArea = body.ui_scope_area ?? null;
      if (uiScopeArea !== null && (typeof uiScopeArea !== 'string' || !uiScopeArea.trim() || uiScopeArea.length > 100)) {
        throw problem(400, '区域限定无效。');
      }
      const turnId = body.turnId ?? null;
      if (turnId !== null && (typeof turnId !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(turnId))) {
        throw problem(400, '消息请求标识无效。');
      }
      if (busyChats.has(id)) throw problem(409, '本会话正在处理上一条消息。');
      busyChats.add(id);
      let complete;
      const lifetime = new Promise(resolve => { complete = resolve; });
      active.add(lifetime);
      let lockedDevice;
      try {
        const session = await get(id);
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
        if (action?.type === 'confirm') {
          if (turnId) {
            const prior = await store.findTurn(id, turnId);
            if (prior.length) return replay(prior);
          }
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
        const history = action ? [] : recentContext(await store.history(id, 80));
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
            if (apply && pending.scheduleDraftVersion === session.scheduleDraftVersion) session.scheduleDraft = null;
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
            reply = await runTurn({
              session, text, history, input, catalog: turnCatalog, messageId: userMessageId, uiScopeArea: uiScopeArea ?? undefined, trace,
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
            });
          }
        } catch (error) {
          if (error.status === 409) throw error;
          console.error('Conversation turn failed:', id, error.code ?? error.name);
          reply = { text: session.phase === 'dispatch_unknown'
            ? '下发未取得明确回执，任务状态未知，请先核实设备记录。'
            : error instanceof DeviceError ? error.message : '本轮处理失败，请查看会话记录后重试。' };
        }
        const { proposal, clarification, readonly, ...message } = reply;
        if (proposal) {
          await issueConfirmation(session, proposal, toolsFor(proposal.deviceId));
          const { id, kind, deviceId, details, taskId, localTaskId, createdAt, expiresAt, groupId, hint, options, mayPreempt, device_state_at_confirm } = session.pending;
          message.card = { id, kind, deviceId, details, taskId, localTaskId, createdAt, expiresAt, groupId, hint, options, mayPreempt, device_state_at_confirm };
        }
        if (clarification || proposal) session.clarification = clarification ?? null;
        const assistantMessageId = await store.commitReply(session, message, turnId, action?.type === 'confirm' ? action.id : null,
          action?.type === 'replace_location' && message.card ? action.id : null, { readonly });
        try { queryLog({ event: 'inspection_turn', chatId: id, deviceId: session.deviceId,
          userMessageId, assistantMessageId, text, action, evidence, reply: message.text }); }
        catch { console.error('Inspection turn log failed'); }
        return { session: await get(id), reply: message, userMessageId, assistantMessageId };
      } finally {
        if (lockedDevice) busyDevices.delete(lockedDevice);
        busyChats.delete(id);
        active.delete(lifetime);
        complete();
      }
    }
  };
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
    case 'device_status':
      return { action: { type: action.type }, text: '查看设备状态', input: { intent: 'device_status' } };
    case 'default_route':
      return { action: { type: action.type }, text: '使用默认巡检路线',
        input: { intent: 'create', route: { selectors: [{ mode: 'default_route' }] }, timing: 'immediate' } };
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
        && typeof action.choice === 'string' && Object.hasOwn(labels, action.choice)) {
        return { action: { type: action.type, id: action.id, choice: action.choice }, text: labels[action.choice] };
      }
      break;
    }
  }
  throw problem(400, '不支持的操作。');
}

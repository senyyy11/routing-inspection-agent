import { randomUUID } from 'node:crypto';
import { ensureTaskDraft, materializeDraftRoute } from '../agent/draft/task-draft.js';
import { availablePoints } from '../agent/semantic/location-resolver.js';
import { migrateRoute } from '../agent/route/route-selector.js';
import { readQueries } from '../agent/query/readonly-query.js';
import { createDeviceQueryService } from './device-query-service.js';
import { createRequestManager } from '../harness/request-manager.js';
import { createDeviceLock } from '../harness/device-lock.js';
import { problem } from '../harness/confirmation-guard.js';
import { createTurnOrchestrator } from '../harness/turn-orchestrator.js';

const pageSize = 40;
const taskPageSize = 50;

export function createChatService({
  store,
  device,
  runTurn,
  catalog,
  loadCatalog = () => catalog,
  mode,
  modelName,
  schedules,
  queryLog = event => console.info(JSON.stringify(event)),
  deviceQueryConfig,
  requestConfig,
  metrics,
  memoryStore,
  memoryRecall,
  summarizer,
  contextAssembler
}) {
  const busyChats = new Set();
  const observedDevices = new Map();
  const queryFocus = new Map();
  const requests = createRequestManager(store, requestConfig);
  const deviceLock = createDeviceLock();
  const deviceCall = typeof device === 'function' ? device : (...args) => device.call(...args);
  const deviceQueries = createDeviceQueryService(deviceCall, deviceQueryConfig);
  const knownDevice = id => catalog.devices.some(item => item.id === id);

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

  const orchestrator = createTurnOrchestrator({
    store,
    device: deviceCall,
    runTurn,
    catalog,
    loadCatalog,
    schedules,
    queryLog,
    deviceQueries,
    deviceLock,
    requests,
    requestConfig,
    busyChats,
    observedDevices,
    queryFocus,
    getSession: get,
    metrics,
    memoryStore,
    memoryRecall,
    summarizer,
    contextAssembler
  });

  return {
    responseTimeoutMs: orchestrator.responseTimeoutMs,
    invalidateDeviceQueries: id => deviceQueries.invalidate(id),
    async deviceOverview(deviceId) {
      if (!knownDevice(deviceId)) throw problem(400, '请选择已配置设备。');
      const evidence = [];
      const trace = (event, detail) => evidence.push({ event, detail });
      const response = await readQueries([{ subject: 'device', ref: { kind: 'none' }, attributes: ['status', 'current_task'] }], {
        session: { deviceId },
        catalog,
        trace,
        zone: schedules?.siteTimeZone,
        tools: {
          readDeviceSnapshot: id => deviceQueries.read(id, trace),
          ...(store.readDeviceTaskMatches && { readDeviceTaskMatches: (id, runs) => store.readDeviceTaskMatches(id, runs) }),
          ...(schedules?.matchRuns && { readScheduleTaskMatches: (id, runs) => schedules.matchRuns(id, runs) })
        }
      });
      try { queryLog({ event: 'inspection_device_overview', deviceId, evidence, reply: response.text }); }
      catch { console.error('Inspection overview log failed'); }
      return { text: response.text };
    },
    drain: () => orchestrator.drain(),
    async list(archived = false, { includeCatalog = true } = {}) {
      const [current, chats] = await Promise.all([includeCatalog ? loadCatalog() : Promise.resolve(null), store.list(archived)]);
      await Promise.all(chats.map(async chat => {
        const activeRequest = requests.state(chat.id);
        if (activeRequest) chat.request = activeRequest;
        else if (chat.request === undefined) chat.request = await store.requestState?.(chat.id) ?? null;
      }));
      return { ...(current && { catalog: { ...current, points: availablePoints(current.points) } }), chats, mode, modelName };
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
    cancelRequest: (id, clientRequestId) => orchestrator.cancelRequest(id, clientRequestId),
    send: (id, body, progress) => orchestrator.send(id, body, progress),
    performSend: (id, body, progress, signal) => orchestrator.performSend(id, body, progress, signal)
  };
}

export const createConversations = createChatService;

import { randomUUID } from 'node:crypto';
import { taskTools } from './task-tools.js';
import { DeviceError } from './device.js';
import { checkConfirmation, executeConfirmation, issueConfirmation, problem } from './operations.js';
import { recentContext } from './context.js';

const stages = {
  device_status: '正在查询设备状态', create: '正在提交巡检任务',
  interrupt: '正在等待打断回执', status: '正在查询任务进度',
  cancel: '正在等待取消回执', alarms: '正在查询任务告警', images: '正在获取巡检图片'
};


const pageSize = 40;
const taskPageSize = 50;
const terminalPhases = new Set(['completed', 'canceled', 'failed']);

export function createConversations({ store, device, runTurn, catalog, mode, modelName }) {
  const busyChats = new Set();
  const busyDevices = new Set();
  const active = new Set();
  const knownDevice = id => catalog.devices.some(device => device.id === id);
  async function get(id) {
    const session = await store.get(id);
    if (!session) throw problem(404, '会话不存在。');
    return session;
  }

  async function closeChat(id, archive) {
    if (busyChats.has(id)) throw problem(409, '本会话正在处理消息，请稍后再试。');
    busyChats.add(id);
    try {
      const session = await get(id);
      if (archive) {
        if (!terminalPhases.has(session.phase)) throw problem(409, '任务结束后才能归档会话。');
        if (!await store.archive(id)) throw problem(409, '会话状态已变化，请刷新后重试。');
      } else {
        if (session.phase !== 'draft' || session.taskId || session.archivedAt) {
          throw problem(409, '只有未下发的草稿会话可以删除。已结束的任务可归档。');
        }
        if (!await store.remove(id)) throw problem(409, '会话状态已变化，请刷新后重试。');
      }
    } finally {
      busyChats.delete(id);
    }
  }

  return {
    drain: () => Promise.all(active),
    async list() {
      return { catalog, chats: await store.list(), mode, modelName };
    },
    async create(deviceId) {
      if (!knownDevice(deviceId)) throw problem(400, '请选择已配置设备。');
      const session = { id: randomUUID(), deviceId, phase: 'draft', draft: {} };
      await store.create(session);
      return session;
    },
    remove: id => closeChat(id, false),
    archive: id => closeChat(id, true),
    async read(id, before) {
      if (before !== null && (!/^\d{1,19}$/.test(before) || BigInt(before) > 9223372036854775807n)) {
        throw problem(400, '历史消息游标无效。');
      }
      const session = await get(id);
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
          const sameAction = action
            ? stored && Object.keys(action).length === Object.keys(stored).length
              && Object.keys(action).every(key => action[key] === stored[key])
            : !stored;
          if (user?.body.text !== text || !sameAction) throw problem(409, '同一请求标识不能用于不同内容。');
          if (!assistant) throw problem(409, '此请求已记录，结果待核实。请先查看会话记录。');
          return { session, reply: assistant.body, userMessageId: user.id, assistantMessageId: assistant.id, replayed: true };
        };
        if (action?.type === 'confirm') {
          if (turnId) {
            const prior = await store.findTurn(id, turnId);
            if (prior.length) return replay(prior);
          }
          checkConfirmation(session, action);
          if (!['dismiss', 'edit'].includes(action.choice)) {
            if (busyDevices.has(session.deviceId)) throw problem(409, '该设备正在处理另一条操作，请稍后重新确认。');
            lockedDevice = session.deviceId;
            busyDevices.add(lockedDevice);
          }
        }
        const history = action ? [] : recentContext(await store.history(id, 80));
        const { userMessageId, existing } = await store.beginTurn(id, text, turnId, action);
        if (existing) return replay(existing);

        session.title ??= text.slice(0, 28);
        progress(action ? '正在处理所选操作' : '正在理解你的请求');
        const tools = taskTools(session, (name, data) => {
          progress(stages[name]);
          return device(session.deviceId, name, data);
        }, store);
        let reply;
        try {
          reply = action?.type === 'confirm'
            ? await executeConfirmation(session, action, tools, store, catalog)
            : await runTurn({
              session, text, history, input, messageId: userMessageId,
              recall: ({ query, sourceField }) => {
                const sources = session.draftSources ?? {};
                const sourceId = Object.hasOwn(sources, sourceField) ? sources[sourceField] : null;
                return sourceId || query ? store.recall(id, query, userMessageId, sourceId) : [];
              },
              tools: {
                deviceStatus: tools.deviceStatus,
                taskResult: (name, limit) => {
                  if (!['status', 'alarms', 'images'].includes(name)) throw new Error('对话只能读取任务状态。');
                  return tools.taskResult(name, limit);
                }
              }
            });
        } catch (error) {
          if (error.status === 409) throw error;
          console.error('Conversation turn failed:', id, error.code ?? error.name);
          reply = { text: session.phase === 'dispatch_unknown'
            ? '下发未取得明确回执，任务状态未知，请先核实设备记录。'
            : error instanceof DeviceError ? error.message : '本轮处理失败，请查看会话记录后重试。' };
        }
        const { proposal, clarification, ...message } = reply;
        if (proposal) {
          issueConfirmation(session, proposal);
          const { id, kind, details, taskId, expiresAt } = session.pending;
          message.card = { id, kind, details, taskId, expiresAt };
        }
        if (clarification || proposal) session.clarification = clarification ?? null;
        const assistantMessageId = await store.commitReply(session, message, tools.observation, turnId);
        return { session, reply: message, userMessageId, assistantMessageId };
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
        input: { intent: 'create', route: 'default', timing: 'immediate' } };
    case 'review_draft':
      return { action: { type: action.type }, text: '核对当前草稿', input: { intent: 'review' } };
    case 'select_area':
      if (typeof action.area === 'string' && action.area.trim() && action.area.length <= 100) {
        return { action: { type: action.type, area: action.area },
          text: '选择区域：' + action.area, input: { intent: 'create', area: action.area } };
      }
      break;
    case 'cancel_request':
      return { action: { type: action.type }, text: '申请取消本会话任务', input: { intent: 'cancel', target: 'bound' } };
    case 'confirm': {
      const labels = { submit: '确认执行', queue: '不打断，排队', interrupt: '确认打断并下发',
        cancel: '确认取消任务', dismiss: '撤回操作提议', edit: '修改参数' };
      if (typeof action.id === 'string' && /^[a-f0-9-]{36}$/.test(action.id)
        && typeof action.choice === 'string' && Object.hasOwn(labels, action.choice)) {
        return { action: { type: action.type, id: action.id, choice: action.choice }, text: labels[action.choice] };
      }
      break;
    }
  }
  throw problem(400, '不支持的操作。');
}

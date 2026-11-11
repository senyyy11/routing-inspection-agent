import assert from 'node:assert/strict';
import test from 'node:test';
import { createConversations } from '../backend/conversations.js';
import { catalog } from '../backend/catalog.js';
import { createAgent } from '../core/agent.js';

function setup(interpret, answer = action => action === 'device_status'
  ? { state: 'idle' } : { status: 'accepted', taskId: 'new-task' }) {
  const sessions = new Map();
  const messages = [];
  const calls = [];
  const save = async session => sessions.set(session.id, structuredClone(session));
  const store = {
    create: save, save, checkpointDispatch: save,
    async claimConfirmation(session, id) {
      const pending = sessions.get(session.id).pending;
      if (pending?.id !== id || pending.state !== 'proposed' || pending.expiresAt <= Date.now()) return false;
      await save(session);
      return true;
    },
    get: async id => structuredClone(sessions.get(id)),
    history: async (id, limit) => messages.filter(message => message.chatId === id).slice(-limit),
    recall: async (id, query) => messages.filter(message => message.chatId === id && message.text.includes(query)).slice(-4),
    beginTurn: async (id, text) => {
      const userMessageId = String(messages.length + 1);
      messages.push({ id: userMessageId, chatId: id, role: 'user', text });
      return { userMessageId };
    },
    commitReply: async (session, reply) => {
      await save(session);
      const id = String(messages.length + 1);
      messages.push({ id, chatId: session.id, role: 'assistant', text: reply.text });
      return id;
    }
  };
  const api = createConversations({ store, catalog, runTurn: createAgent(catalog, interpret),
    device: async (id, action, data) => { calls.push([id, action, data]); return answer(action); } });
  const send = (chat, input) => api.send(chat.id, input, () => {});
  return { api, send, calls, messages };
}

const coffee = { intent: 'create', points: [{ point: '咖啡店', detection: 'window' }], timing: 'immediate' };
const confirm = (pending, choice = 'submit') => ({ action: { type: 'confirm', id: pending.id, choice } });

test('natural language only prepares a draft and obsolete confirmations cannot dispatch', async () => {
  const { api, send, calls } = setup(async ({ text }) => ({ input: text === '调整优先级'
    ? { intent: 'create', priority: 'high' } : coffee }));
  const chat = await api.create('dog-001');
  const first = await send(chat, { text: '现在去咖啡店' });
  assert.equal(first.session.pending.kind, 'submit');
  assert.equal(first.session.pending.state, 'proposed');
  assert.equal(first.reply.card.id, first.session.pending.id);
  assert.deepEqual(first.reply.card.details.points, [{ name: '转角咖啡', skill: '开关窗' }]);
  const next = await send(chat, { text: '调整优先级' });
  await assert.rejects(send(chat, confirm(first.session.pending)), { status: 409 });
  assert.deepEqual(calls, []);
  const result = await send(chat, confirm(next.session.pending));
  assert.equal(result.session.taskId, 'new-task');
  assert.equal(result.reply.dispatch.status, 'accepted');
  assert.deepEqual(calls.map(([, action]) => action), ['device_status', 'create']);
  assert.equal(calls[1][2].priority, 'high');
});

test('explicit device and route-wide detection conflicts are rejected before confirmation', async () => {
  const { api, send, calls } = setup(async ({ text }) => ({ input: {
    intent: 'create', route: 'default', timing: 'immediate', detection: 'fire',
    ...(text === '错设备' && { device: '二号狗' })
  } }));
  const chat = await api.create('dog-001');
  assert.match((await send(chat, { text: '错设备' })).reply.text, /一号狗.*二号狗/);
  const result = await send(chat, { text: '全线检测火情' });
  assert.match(result.reply.text, /转角咖啡.*暂不支持/);
  assert.equal(result.session.pending, null);
  assert.deepEqual(calls, []);
});

test('old task fields survive a long exchange and earlier evidence is recalled once', async () => {
  const { api, send, calls } = setup(async ({ text, session, history, evidence }) => {
    if (text === '东门查落叶') return { input: { intent: 'create', points: [{ point: '东门' }], detection: 'leaves' } };
    if (text === '还是最早提到的东门，明早八点巡两次') {
      assert.equal(session.draft.detection, 'leaves');
      assert.ok(history.every(message => message.text !== '东门查落叶'));
      if (!evidence) return { input: { intent: 'recall', query: '东门' } };
      assert.equal(evidence[0].text, '东门查落叶');
      return { input: { intent: 'create', timing: 'scheduled', startAt: '2099-01-01T08:00:00+08:00', count: 2 } };
    }
    return { input: { intent: 'unknown' }, reply: '聊聊别的话。'.repeat(45) };
  });
  const chat = await api.create('dog-001');
  await send(chat, { text: '东门查落叶' });
  for (let index = 0; index < 24; index++) await send(chat, { text: '其他问题'.repeat(130) });
  const drafted = await send(chat, { text: '还是最早提到的东门，明早八点巡两次' });
  await send(chat, confirm(drafted.session.pending));
  assert.deepEqual(calls.map(([, action]) => action), ['create']);
  assert.equal(calls[0][2].points[0].pointId, 'p2');
  assert.equal(calls[0][2].count, 2);
});

test('an unrelated model turn does not block a device confirmation in another session', async () => {
  let beginModel;
  let finishModel;
  const started = new Promise(resolve => { beginModel = resolve; });
  const blocked = new Promise(resolve => { finishModel = resolve; });
  const { api, send, calls } = setup(async ({ text }) => {
    assert.equal(text, '普通聊天');
    beginModel();
    await blocked;
    return { input: { intent: 'unknown' }, reply: '你好。' };
  });
  const first = await api.create('dog-001');
  const second = await api.create('dog-001');
  const waiting = send(first, { text: '普通聊天' });
  try {
    await started;
    const drafted = await send(second, { action: { type: 'default_route' } });
    await send(second, confirm(drafted.session.pending));
    assert.deepEqual(calls.map(([, action]) => action), ['device_status', 'create']);
  } finally {
    finishModel();
    await waiting;
  }
});

test('confirmation-like free text cannot write to a device', async () => {
  const { api, send, calls } = setup(async ({ text }) => ({ input: text === '确认下发'
    ? { intent: 'create' } : coffee }));
  const chat = await api.create('dog-001');
  await send(chat, { text: '现在去咖啡店' });
  await send(chat, { text: '确认下发' });
  assert.deepEqual(calls, []);
});

test('editing and expiration close a card without writing to the device', async t => {
  t.mock.method(Date, 'now', () => 1000);
  const { api, send, calls } = setup(async () => ({ input: coffee }));
  const chat = await api.create('dog-001');
  const first = await send(chat, { text: '现在去咖啡店' });
  await send(chat, confirm(first.session.pending, 'edit'));
  await assert.rejects(send(chat, confirm(first.session.pending)), { status: 409 });
  const second = await send(chat, { action: { type: 'review_draft' } });
  assert.equal(second.reply.card.expiresAt, 61000);
  Date.now.mock.mockImplementation(() => 61000);
  await assert.rejects(send(chat, confirm(second.session.pending)), { status: 409 });
  assert.deepEqual(calls, []);
});

test('canceling the current external task does not bind it to the chat', async () => {
  const { api, send, calls } = setup(async ({ text }) => ({ input: text === '查当前任务'
    ? { intent: 'current_task' } : { intent: 'cancel', target: 'current', targetTaskId: 'external-A' } }),
  action => action === 'device_status' ? { state: 'busy', taskId: 'external-A', priority: 'normal' } : { status: 'accepted' });
  const chat = await api.create('dog-001');
  await send(chat, { text: '查当前任务' });
  const preview = await send(chat, { text: '取消 external-A' });
  assert.equal(preview.reply.card.taskId, 'external-A');
  assert.equal(calls.length, 1);
  const result = await send(chat, confirm(preview.session.pending, 'cancel'));
  assert.deepEqual(calls.at(-1), ['dog-001', 'cancel', { taskId: 'external-A' }]);
  assert.match(result.reply.text, /已接收取消请求/);
  assert.equal(result.session.taskId, undefined);
});

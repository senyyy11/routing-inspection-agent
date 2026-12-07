import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequestManager } from '../harness/request-manager.js';
import { createConversations } from '../backend/chat-service.js';
import { createAgent } from '../agent/pipeline.js';
import { catalog } from '../backend/catalog.js';

function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}

function setup(interpret, requestConfig) {
  const sessions = new Map(), messages = [], requestStates = new Map(), calls = [], logs = [];
  const save = async session => sessions.set(session.id, structuredClone(session));
  const store = {
    create: save, saveOperation: save,
    get: async id => structuredClone(sessions.get(id)),
    list: async () => [...sessions.values()].map(session => structuredClone(session)),
    saveRequest: async (id, requestId, record) => requestStates.set(id, structuredClone(record)),
    requestState: async id => requestStates.get(id),
    history: async id => messages.filter(row => row.chatId === id).map(row => ({ ...row.body, id: row.id, role: row.role })),
    findTurn: async (id, turnId) => messages.filter(row => row.chatId === id && row.turnId === turnId),
    async beginTurn(id, text, turnId, action, uiScopeArea) {
      const userMessageId = String(messages.length + 1);
      messages.push({ id: userMessageId, chatId: id, role: 'user', turnId,
        body: { text, ...(action && { action }), ...(uiScopeArea && { ui_scope_area: uiScopeArea }) } });
      return { userMessageId };
    },
    async commitReply(session, body, turnId, _confirmation, _replace, options) {
      if (!options.readonly) await save(session);
      const id = String(messages.length + 1);
      messages.push({ id, chatId: session.id, role: 'assistant', turnId, body: structuredClone(body) });
      return id;
    },
    async claimConfirmation(session, id) {
      const pending = sessions.get(session.id).pending;
      if (pending?.id !== id || pending.state !== 'proposed') return false;
      await save(session);
      return true;
    },
    checkpointDispatch: async (_session, _command, _summary, id) => id,
    finishDispatch: async () => {}, observeTask: async () => {}
  };
  const api = createConversations({ store, catalog, requestConfig, runTurn: createAgent(catalog, interpret),
    queryLog: async record => logs.push(record),
    device: async (id, action) => {
      calls.push([id, action]);
      return action === 'device_status' ? { state: 'idle' } : { taskId: 'new-task', status: 'accepted' };
    } });
  return { api, messages, calls, sessions, logs, requestStates };
}

test('request manager limits concurrency, queues and shares a duplicate in-flight request', async () => {
  const manager = createRequestManager({}, { concurrency: 1, timeoutMs: 1000 });
  const first = deferred(), second = deferred(), started = [];
  const run = (name, pending) => async () => { started.push(name); await pending.promise; return { session: {}, reply: { text: name } }; };
  const a = manager.submit('a', 'request-a', '{}', run('a', first));
  const duplicate = manager.submit('a', 'request-a', '{}', () => assert.fail('duplicate executed'));
  const b = manager.submit('b', 'request-b', '{}', run('b', second));
  await delay(0);
  assert.deepEqual(started, ['a']);
  assert.equal(manager.state('b').state, 'queued');
  await assert.rejects(manager.submit('a', 'different', '{}', run('other', second)), { status: 409 });
  first.resolve();
  assert.equal((await a).reply.text, (await duplicate).reply.text);
  await delay(0);
  assert.deepEqual(started, ['a', 'b']);
  second.resolve();
  assert.equal((await b).session.request.state, 'completed');
});

test('snapshot exposes pending state, separate chats proceed, and request replay creates one turn', async () => {
  const started = deferred(), completion = deferred();
  let modelCalls = 0;
  const { api, messages } = setup(async ({ text }) => {
    modelCalls++;
    if (text === 'slow') { started.resolve(); await completion.promise; }
    return { input: { intent: 'chat' }, reply: text };
  });
  const a = await api.create('dog-001'), b = await api.create('dog-002');
  const body = { text: 'slow', client_request_id: 'client-request-slow' };
  const pending = api.send(a.id, body);
  await started.promise;
  assert.equal((await api.read(a.id, null)).session.request.state, 'pending');
  const repeated = api.send(a.id, body);
  await assert.rejects(api.send(a.id, { text: 'second' }), /上一条还在处理中/);
  assert.equal((await api.send(b.id, { text: 'fast' })).reply.text, 'fast');
  completion.resolve();
  assert.equal((await pending).reply.text, 'slow');
  assert.equal((await repeated).reply.text, 'slow');
  const replay = await api.send(a.id, body);
  assert.equal(replay.replayed, true);
  assert.equal(modelCalls, 2);
  assert.equal(messages.filter(message => message.chatId === a.id).length, 2);
});

test('cancellation and timeout finish a durable turn even if the model ignores abort', async () => {
  for (const cancel of [true, false]) {
    const started = deferred(), completion = deferred();
    const { api, requestStates, messages } = setup(async () => {
      started.resolve();
      await completion.promise;
      return { input: { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'default_route', route_id: 'default_1' }] }, detections: ['window'] } };
    }, { timeoutMs: 30, concurrency: 1 });
    const chat = await api.create('dog-001');
    const pending = api.send(chat.id, { text: 'slow', client_request_id: 'client-request-cancel' });
    await started.promise;
    if (cancel) assert.equal((await api.cancelRequest(chat.id, 'client-request-cancel')).cancelled, true);
    const result = await pending;
    assert.equal(requestStates.get(chat.id).state, cancel ? 'cancelled' : 'failed');
    assert.match(result.reply.text, cancel ? /停止生成/ : /超时/);
    assert.equal(result.reply.card, undefined);
    completion.resolve();
    await delay(0);
    assert.equal(messages.filter(message => message.role === 'assistant').length, 1);
    assert.equal((await api.read(chat.id, null)).session.taskDraft, undefined);
  }
});

test('confirmation may finish during a pending model edit, which cannot resurrect the dispatched draft', async () => {
  const started = deferred(), completion = deferred();
  const { api, calls } = setup(async () => {
    started.resolve();
    await completion.promise;
    return { input: { intent: 'create', mode: 'update', priority: 'high' } };
  });
  const chat = await api.create('dog-001');
  const step1 = await api.send(chat.id, { action: { type: 'default_route', route_id: 'default_1', draft_id: null, target_device: 'dog-001' } });
  const ready = await api.send(chat.id, {
    action: {
      type: 'draft_slot',
      draft_id: step1.session.taskDraft.draft_id,
      target_device: 'dog-001',
      slot: 'task_detections',
      value: { point_detections: ['window'], global_detections: [], mode: 'explicit' }
    }
  });
  const pending = api.send(chat.id, { text: 'edit' });
  await started.promise;
  const card = ready.reply.card;
  const confirmation = { action: { type: 'confirm', id: card.id, choice: 'submit', draft_id: card.draft_id, draft_version: card.draft_version },
    client_request_id: 'confirm-request-once' };
  await api.send(chat.id, confirmation);
  completion.resolve();
  assert.match((await pending).reply.text, /已下发，未做修改/);
  assert.equal(calls.filter(([, action]) => action === 'create').length, 1);
  assert.equal((await api.read(chat.id, null)).session.taskDraft, null);
  await assert.rejects(api.send(chat.id, { action: { type: 'confirm', id: card.id, choice: 'submit' } }), { status: 409 });
});

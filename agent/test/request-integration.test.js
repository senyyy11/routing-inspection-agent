import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openStore } from '../backend/store/store.js';
import { createConversations } from '../backend/chat-service.js';
import { createAgent } from '../agent/pipeline.js';
import { catalog } from '../backend/catalog.js';

const database = process.env.TEST_DATABASE_URL;
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const confirmation = card => ({ type: 'confirm', id: card.id, choice: 'submit',
  draft_id: card.draft_id, draft_version: card.draft_version });

test('database request persistence, duplicate replay, cancellation and late model edit after confirmation', { skip: !database }, async () => {
  const store = await openStore(database);
  const logs = [], calls = [];
  const started = deferred(), answer = deferred();
  let modelCalls = 0;
  const api = createConversations({ store, catalog, requestConfig: { concurrency: 2, timeoutMs: 5000 },
    queryLog: record => logs.push(record),
    runTurn: createAgent(catalog, async ({ text }) => {
      modelCalls++;
      if (text === 'delayed edit') { started.resolve(); await answer.promise; return { input: { intent: 'create', mode: 'update', priority: 'high' } }; }
      if (text === 'cancel me') { await new Promise(() => {}); }
      return { input: { intent: 'chat' }, reply: text };
    }),
    device: async (id, action) => {
      calls.push([id, action]);
      return action === 'device_status' ? { state: 'idle' } : { status: 'accepted', taskId: crypto.randomUUID() };
    }
  });
  try {
    const chat = await api.create('dog-001');
    const ready = await api.send(chat.id, { action: { type: 'default_route', draft_id: null, target_device: 'dog-001' } });
    const requestId = crypto.randomUUID();
    const body = { text: 'delayed edit', client_request_id: requestId };
    const pending = api.send(chat.id, body);
    await started.promise;
    assert.equal((await api.read(chat.id, null)).session.request.state, 'pending');
    const same = api.send(chat.id, body);
    await assert.rejects(api.send(chat.id, { text: 'second message' }), /上一条/);
    await assert.rejects(api.send(chat.id, { action: { type: 'confirm', id: ready.reply.card.id, choice: 'submit' } }), { status: 409 });
    const action = confirmation(ready.reply.card);
    const submitted = await api.send(chat.id, { action, client_request_id: crypto.randomUUID() });
    assert.equal(submitted.reply.dispatch.deviceId, 'dog-001');
    answer.resolve();
    assert.match((await pending).reply.text, /已下发，未做修改/);
    assert.equal((await same).assistantMessageId, (await pending).assistantMessageId);
    const replay = await api.send(chat.id, body);
    assert.equal(replay.replayed, true);
    assert.equal(modelCalls, 1);
    assert.equal(calls.filter(([, action]) => action === 'create').length, 1);
    assert.equal((await api.read(chat.id, null)).session.taskDraft, null);
    assert.equal((await store.findTurn(chat.id, requestId)).length, 2);
    assert.ok(logs.some(log => log.evidence.some(event => event.event === 'draft_conflict')));

    const cancelId = crypto.randomUUID();
    const cancelled = api.send(chat.id, { text: 'cancel me', client_request_id: cancelId });
    for (let attempt = 0; attempt < 20 && (await api.read(chat.id, null)).session.request.state !== 'pending'; attempt++) await delay(5);
    await api.cancelRequest(chat.id, cancelId);
    assert.equal((await cancelled).session.request.state, 'cancelled');
    assert.equal((await store.requestState(chat.id)).state, 'cancelled');
    assert.match((await api.read(chat.id, null)).messages.at(-1).text, /停止生成/);
  } finally {
    answer.resolve();
    await api.drain();
    await store.close();
  }
});

test('database version guard rejects changed drafts and stale confirmations while snapshot state recovers', { skip: !database }, async () => {
  const store = await openStore(database);
  const started = deferred(), done = deferred();
  const api = createConversations({ store, catalog, queryLog: () => {},
    runTurn: createAgent(catalog, async () => {
      started.resolve(); await done.promise;
      return { input: { intent: 'create', mode: 'update', priority: 'high' } };
    }), device: async () => ({ state: 'idle' })
  });
  try {
    const chat = await api.create('dog-001');
    const ready = await api.send(chat.id, { action: { type: 'default_route', draft_id: null, target_device: 'dog-001' } });
    const pending = api.send(chat.id, { text: 'delayed change' });
    await started.promise;
    const current = await store.get(chat.id);
    current.taskDraft.version++;
    current.draftVersion = current.taskDraft.version;
    await store.save(current);
    done.resolve();
    assert.match((await pending).reply.text, /发生了变化/);
    await assert.rejects(api.send(chat.id, { action: confirmation(ready.reply.card) }), { status: 409 });
    assert.equal((await store.get(chat.id)).draft.priority, 'normal');
    const id = crypto.randomUUID();
    await store.saveRequest(chat.id, id, { client_request_id: id, state: 'pending', body: { text: 'interrupted' },
      created_at: new Date().toISOString(), deadline_at: new Date(Date.now() - 1000).toISOString() });
    assert.equal((await store.requestState(chat.id)).state, 'failed');
  } finally {
    done.resolve();
    await api.drain();
    await store.close();
  }
});

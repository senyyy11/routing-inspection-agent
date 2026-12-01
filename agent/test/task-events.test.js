import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { catalog } from '../backend/catalog.js';
import { openStore } from '../backend/store/store.js';
import { createConversations } from '../backend/chat-service.js';
import { createHttpServer } from '../backend/http.js';
import { createAgent } from '../agent/pipeline.js';
import { parseEvents } from '../ui/stream.js';

const database = process.env.TEST_DATABASE_URL;

test('cross-instance interruption updates only the targeted task, with durable SSE replay', { skip: !database }, async () => {
  let running, count = 0, cancelReply = 'accepted';
  const device = async (_id, action, data) => {
    if (action === 'device_status') return running
      ? { state: 'busy', taskId: running, priority: 'normal' } : { state: 'idle' };
    if (action === 'create') {
      if (++count === 3) return { status: 'rejected', reason: 'test rejection' };
      const taskId = `sync-test-${count}-${Date.now()}`;
      const status = !running && Date.parse(data.startAt) <= Date.now() ? 'running' : 'queued';
      if (status === 'running') running = taskId;
      return { taskId, status };
    }
    if (action === 'cancel') {
      if (cancelReply === 'canceled' && running === data.taskId) running = null;
      return { status: cancelReply };
    }
    throw new Error(`Unexpected device action: ${action}`);
  };
  const instances = [];
  async function instance() {
    const applicationName = `task-sse-test-${process.pid}-${instances.length}`;
    const databaseUrl = new URL(database);
    databaseUrl.searchParams.set('application_name', applicationName);
    const store = await openStore(databaseUrl.href);
    const conversations = createConversations({ store, device, catalog,
      runTurn: createAgent(catalog, async () => ({ input: { intent: 'cancel', target: 'current', targetTaskId: running } })) });
    const server = createHttpServer(conversations, () => true);
    instances.push({ server, store });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return { store, applicationName, url: `http://127.0.0.1:${server.address().port}/api/chats` };
  }
  const signal = AbortSignal.timeout(15000);
  async function api(url, body) {
    const response = await fetch(url, { signal, ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    assert.ok(response.ok, `${response.status}: ${url}`);
    return response.json();
  }
  async function stream(url, since) {
    const abort = new AbortController();
    const response = await fetch(url + '/task/events', { signal: AbortSignal.any([signal, abort.signal]),
      headers: { Accept: 'text/event-stream', ...(since && { 'Last-Event-ID': since }) } });
    assert.equal(response.status, 200);
    const events = parseEvents(response.body)[Symbol.asyncIterator]();
    return { next: async () => (await events.next()).value, stop: () => abort.abort() };
  }
  const action = (url, type, fields = {}) => api(url, { action: { type, ...(type === 'default_route' && { draft_id: null, target_device: 'dog-001' }), ...fields } });
  const confirm = (url, proposal, choice = 'submit') => action(url, 'confirm', { id: proposal.reply.card.id, choice, draft_id: proposal.reply.card.draftId ?? null, draft_version: proposal.reply.card.draftVersion ?? 0 });
  try {
    const a = await instance();
    const b = await instance();
    const chatA = a.url + '/' + (await api(a.url, { deviceId: 'dog-001' })).id;
    const chatB = b.url + '/' + (await api(b.url, { deviceId: 'dog-001' })).id;
    const first = (await confirm(chatA, await action(chatA, 'default_route'))).reply.dispatch;
    const second = (await confirm(chatA, await action(chatA, 'default_route'))).reply.dispatch;
    assert.notEqual(first.id, second.id);
    const choices = (await api(chatA, { text: '取消当前任务' })).reply.taskChoices.items;
    assert.deepEqual(new Set(choices.map(task => task.id)), new Set([first.id, second.id]));
    const wrong = await action(chatB, 'cancel_request', { taskId: first.id });
    assert.equal(wrong.reply.card, undefined);
    const selected = await action(chatA, 'cancel_request', { taskId: second.id });
    assert.equal(selected.reply.card.taskId, second.taskId);
    await confirm(chatA, selected, 'cancel');

    assert.equal((await fetch(chatA, { method: 'DELETE', signal })).status, 409);
    assert.equal((await fetch(chatA + '/archive', { method: 'POST', signal })).status, 204);
    assert.equal((await api(chatA)).session.canDelete, false);

    const live = await stream(chatA);
    const snapshot = await live.next();
    assert.equal(snapshot.type, 'task_snapshot');
    assert.equal(snapshot.data.tasks.find(task => task.id === second.id).status, 'queued');
    assert.equal(snapshot.data.tasks.find(task => task.id === second.id).cancelState, 'pending');
    cancelReply = 'canceled';
    const operation = await confirm(chatB, await action(chatB, 'default_route'), 'interrupt');
    assert.match(operation.reply.text, /已停止.*拒绝/);
    const canceled = await live.next();
    live.stop();
    assert.equal(canceled.type, 'task_changed');
    assert.equal(canceled.data.task.id, first.id);
    assert.equal(canceled.data.task.status, 'canceled');
    await a.store.observeTask('dog-001', first.taskId, { status: 'running' });
    await a.store.observeTask('dog-001', first.taskId, { status: 'canceled' });
    await delay(10);
    const replay = await stream(chatA.replace(a.url, b.url), snapshot.data.version);
    assert.deepEqual(await replay.next(), canceled);
    replay.stop();
    const restored = await api(chatA);
    assert.equal(restored.session.taskVersion, canceled.data.version);
    assert.equal(restored.session.tasks.find(task => task.id === first.id).status, 'canceled');
    assert.equal(restored.session.tasks.find(task => task.id === second.id).status, 'queued');

    const listenerGap = await stream(chatA);
    assert.equal((await listenerGap.next()).data.version, canceled.data.version);
    const admin = new pg.Client({ connectionString: database });
    await admin.connect();
    try {
      const { rows } = await admin.query(`SELECT pg_terminate_backend(pid) AS stopped FROM pg_stat_activity
        WHERE application_name=$1 AND query='LISTEN inspection_task_changed'`, [a.applicationName]);
      assert.deepEqual(rows, [{ stopped: true }]);
      await b.store.observeTask('dog-001', second.taskId, { status: 'canceled' });
      const recovered = await listenerGap.next();
      assert.equal(recovered.data.task.id, second.id);
      assert.equal(recovered.data.task.status, 'canceled');
      assert.equal((await api(chatA)).session.canDelete, true);
    } finally {
      listenerGap.stop();
      await admin.end();
    }
  } finally {
    for (const { server, store } of instances) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await store.close();
    }
  }
});

test('migration preserves old chat-keyed tasks and permits a second task in the same chat', { skip: !database }, async () => {
  const schema = `legacy_task_${process.pid}`;
  const admin = new pg.Client({ connectionString: database });
  await admin.connect();
  let store;
  try {
    await admin.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema};
      CREATE TABLE inspection_chats(id text PRIMARY KEY, device_id text NOT NULL, state jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE inspection_tasks(chat_id text PRIMARY KEY REFERENCES inspection_chats(id), device_id text NOT NULL,
        device_task_id text, status text NOT NULL, command jsonb, updated_at timestamptz NOT NULL DEFAULT now());
      INSERT INTO inspection_chats VALUES('legacy','dog-001','{"id":"legacy","deviceId":"dog-001","phase":"completed","taskId":"first","draft":{}}');
      INSERT INTO inspection_tasks(chat_id,device_id,device_task_id,status,command)
        VALUES('legacy','dog-001','first','completed','{"priority":"high"}');`);
    const scoped = new URL(database);
    scoped.searchParams.set('options', `-c search_path=${schema}`);
    store = await openStore(scoped.href);
    const before = await store.get('legacy');
    assert.equal(before.tasks[0].status, 'completed');
    const next = await store.checkpointDispatch(before, { points: [] });
    await store.finishDispatch(before.id, next, { taskId: 'second', status: 'queued' });
    const after = await store.get('legacy');
    assert.equal(after.canArchive, true);
    assert.equal(after.canDelete, false);
    assert.deepEqual(new Set(after.tasks.map(task => task.taskId)), new Set(['first', 'second']));
    assert.equal((await store.listTasks('dog-001', 10, 0)).find(task => task.taskId === 'first').command.priority, 'high');
  } finally {
    await store?.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});

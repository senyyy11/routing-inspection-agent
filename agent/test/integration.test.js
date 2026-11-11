import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createServer } from 'node:net';
import createBroker from 'aedes';
import { startDemo } from '../demo.js';
import { parseEvents } from '../ui/stream.js';
import { openStore } from '../backend/store.js';
import { openDevice, requestTopic } from '../backend/device.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
test('HTTP, PostgreSQL and MQTT simulated devices work together', { skip: !DATABASE_URL }, async t => {
  const config = { DATABASE_URL, PORT: '0', MODEL_BASE_URL: 'http://model.invalid/v1', MODEL_NAME: 'test-model' };
  const realFetch = globalThis.fetch;
  const intents = {
    '当前执行的任务是什么': { intent: 'current_task' },
    '去咖啡店查开关窗': { intent: 'create', points: [{ point: 'p1', detection: 'window' }] },
    '立即执行': { intent: 'create', timing: 'immediate' },
    '再巡检一次': { intent: 'create', route: 'default', timing: 'immediate' },
    '查任务进度': { intent: 'status' },
    '查告警记录': { intent: 'alarms' },
    '给我看最新一张图片': { intent: 'images' },
    '给我看三张图片': { intent: 'images', limit: 3 }
  };
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url !== config.MODEL_BASE_URL + '/chat/completions') return realFetch(url, options);
    const messages = JSON.parse(options.body).messages;
    const text = messages.at(-1).content;
    let intent = intents[text] ?? { intent: 'unknown', reply: '可以查询或安排巡检。' };
    if (text === '按之前的点位立即执行') {
      const evidence = messages.find(message => message.content.startsWith('{"recalledMessages":'));
      if (evidence) {
        assert.equal(JSON.parse(evidence.content).recalledMessages[0].text, '去咖啡店查开关窗');
        intent = { intent: 'create', timing: 'immediate' };
      } else {
        intent = { intent: 'recall', sourceField: 'points' };
      }
    }
    const content = JSON.stringify(intent);
    return Promise.resolve(Response.json({ choices: [{ message: { content } }] }));
  });
  let app = await startDemo(config);
  async function api(path, input) {
    const response = await fetch(`http://127.0.0.1:${app.server.address().port}${path}`, input ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input)
    } : undefined);
    assert.equal(response.ok, true, `${path}: ${response.status}`);
    return response.json();
  }
  try {
    const base = '/api/chats';
    assert.deepEqual(await api('/health/live'), { status: 'live' });
    assert.deepEqual(await api('/health/ready'), { status: 'ready' });
    const home = await fetch(`http://127.0.0.1:${app.server.address().port}/`);
    assert.match(await home.text(), /巡检对话智能体/);
    const bundle = await fetch(`http://127.0.0.1:${app.server.address().port}/chat.js`);
    assert.equal(bundle.status, 200);
    assert.match(await bundle.text(), /react-virtuoso|data-virtuoso-scroller/);
    const first = await api(base, { deviceId: 'dog-001' });
    const second = await api(base, { deviceId: 'dog-002' });
    const chat = (session, text) => api(base + '/' + session.id, { text });
    const action = (session, input) => api(base + '/' + session.id, { action: input });
    const confirm = (session, choice = 'submit') => ({ type: 'confirm', id: session.pending.id, choice });
    assert.match((await action(first, { type: 'device_status' })).reply.text, /空闲/);
    assert.match((await action(second, { type: 'device_status' })).reply.text, /任务中/);
    const preview = await action(second, { type: 'default_route' });
    const busy = await action(second, confirm(preview.session));
    assert.match(busy.reply.text, /优先级/);
    assert.match((await chat(second, '当前执行的任务是什么')).reply.text, /模拟预置任务.*existing-task/);
    assert.match((await action(second, confirm(busy.session, 'queue'))).reply.text, /已排队/);
    const cancellation = await action(second, { type: 'cancel_request' });
    assert.match((await action(second, confirm(cancellation.session, 'cancel'))).reply.text, /已取消/);

    assert.match((await action(first, { type: 'select_area', area: '东区' })).reply.text, /点位/);
    assert.match((await chat(first, '去咖啡店查开关窗')).reply.text, /开始时间/);
    for (let turn = 0; turn < 8; turn++) await chat(first, '请说明可用操作');
    const turnId = 'integration-dispatch-turn';
    const drafted = await chat(first, '按之前的点位立即执行');
    assert.equal(drafted.session.taskId, undefined);
    const dispatch = { action: confirm(drafted.session), turnId };
    const dispatchResponse = await fetch(`http://127.0.0.1:${app.server.address().port}${base}/${first.id}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(dispatch)
    });
    const dispatchEvents = [];
    for await (const event of parseEvents(dispatchResponse.body)) dispatchEvents.push(event);
    const created = dispatchEvents.at(-1).data;
    const dispatched = dispatchEvents.findIndex(event => event.type === 'task_dispatched');
    assert.ok(dispatched >= 0 && dispatched < dispatchEvents.findIndex(event => event.type === 'delta'));
    assert.equal(dispatchEvents[dispatched].data.taskId, created.session.taskId);
    assert.ok(created.session.taskId);
    const repeated = await api(base + '/' + first.id, dispatch);
    assert.equal(repeated.assistantMessageId, created.assistantMessageId);
    assert.equal(repeated.session.taskId, created.session.taskId);
    const replay = await fetch(`http://127.0.0.1:${app.server.address().port}${base}/${first.id}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(dispatch)
    });
    assert.match(replay.headers.get('content-type'), /^text\/event-stream/);
    const replayed = [];
    for await (const event of parseEvents(replay.body)) replayed.push(event);
    assert.equal(replayed.at(-1).data.assistantMessageId, created.assistantMessageId);
    assert.equal(replayed.some(event => event.type === 'stage'), false);
    assert.equal(replayed.some(event => event.type === 'task_dispatched'), false);
    const conflicting = await fetch(`http://127.0.0.1:${app.server.address().port}${base}/${first.id}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '取消任务', turnId })
    });
    assert.equal(conflicting.status, 409);
    const oversized = await fetch(`http://127.0.0.1:${app.server.address().port}${base}/${first.id}`, {
      method: 'POST', body: 'a'.repeat(12001)
    });
    assert.equal(oversized.status, 413);
    const chunked = await fetch(`http://127.0.0.1:${app.server.address().port}${base}/${first.id}`, {
      method: 'POST', duplex: 'half',
      body: new ReadableStream({ start(controller) {
        controller.enqueue(new Uint8Array(8000));
        controller.enqueue(new Uint8Array(8000));
        controller.close();
      } })
    });
    assert.equal(chunked.status, 413);
    const submitted = await api('/api/tasks?deviceId=dog-001');
    const task = submitted.tasks.find(item => item.chatId === first.id);
    assert.equal(task.taskId, created.session.taskId);
    assert.equal(task.command.points[0].pointId, 'p1');
    await setTimeout(3300);
    assert.match((await chat(first, '查任务进度')).reply.text, /已完成/);
    assert.equal((await api('/api/tasks?deviceId=dog-001')).tasks.find(item => item.chatId === first.id).status, 'completed');
    assert.match((await chat(first, '查告警记录')).reply.text, /暂无告警/);
    assert.equal((await chat(first, '给我看最新一张图片')).reply.images.length, 1);
    assert.match((await chat(first, '给我看三张图片')).reply.text, /共拍摄 1 张/);

    const legacy = await api(base, { deviceId: 'dog-002' });
    const store = await openStore(DATABASE_URL);
    try { await store.save({ ...legacy, phase: 'completed', taskId: 'legacy-task' }); }
    finally { await store.close(); }
    await app.close();
    app = await startDemo(config);
    const restored = await api(base + '/' + first.id);
    assert.equal((await api('/api/tasks?deviceId=dog-001')).tasks.find(item => item.chatId === first.id).status, 'completed');
    const migrated = (await api('/api/tasks?deviceId=dog-002')).tasks.find(item => item.chatId === legacy.id);
    assert.equal(migrated.taskId, 'legacy-task');
    assert.equal(migrated.status, 'completed');
    assert.equal(migrated.command, null);
    assert.equal(restored.session.taskId, created.session.taskId);
    assert.equal(restored.session.phase, 'completed');
    assert.ok(restored.messages.length >= 12);
    const replayAfterRestart = await api(base + '/' + first.id, dispatch);
    assert.equal(replayAfterRestart.assistantMessageId, created.assistantMessageId);
    assert.match((await chat(first, '再巡检一次')).reply.text, /新建会话/);

    const stream = await fetch(`http://127.0.0.1:${app.server.address().port}${base}/${second.id}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ action: { type: 'device_status' } })
    });
    assert.match(stream.headers.get('content-type'), /text\/event-stream/);
    const events = [];
    for await (const event of parseEvents(stream.body)) events.push(event);
    assert.deepEqual(events.slice(0, 2).map(event => event.type), ['stage', 'stage']);
    const done = events.at(-1);
    assert.equal(done.type, 'done');
    assert.equal(events.filter(event => event.type === 'delta').map(event => event.data.text).join(''), done.data.reply.text);
    assert.ok(events.filter(event => event.type === 'delta').length > 1);
    const saved = await api(base + '/' + second.id);
    assert.equal(saved.messages.at(-1).id, done.data.assistantMessageId);

    for (let turn = 0; turn < 22; turn++) await chat(first, '再巡检一次');
    const newest = await api(base + '/' + first.id);
    const earlier = await api(base + '/' + first.id + '?before=' + newest.before);
    assert.equal(newest.messages.length, 40);
    assert.ok(earlier.messages.length > 0);
    assert.ok(BigInt(earlier.messages.at(-1).id) < BigInt(newest.messages[0].id));

    const chatUrl = id => `http://127.0.0.1:${app.server.address().port}${base}/${id}`;
    const remove = id => fetch(chatUrl(id), { method: 'DELETE' });
    const archive = id => fetch(chatUrl(id) + '/archive', { method: 'POST' });
    assert.equal((await remove(first.id)).status, 409);
    assert.equal((await archive(first.id)).status, 204);
    assert.equal((await archive(first.id)).status, 204);
    assert.ok(!(await api(base)).chats.some(item => item.id === first.id));
    const archived = await api(base + '/' + first.id);
    assert.ok(archived.session.archivedAt);
    assert.equal(archived.messages.at(-1).id, newest.messages.at(-1).id);
    assert.ok((await api(base + '/' + first.id + '?before=' + archived.before)).messages.length > 0);
    assert.equal((await fetch(chatUrl(first.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '查进度' })
    })).status, 409);
    const retained = (await api('/api/tasks?deviceId=dog-001')).tasks.find(item => item.chatId === first.id);
    assert.equal(retained.taskId, created.session.taskId);
    assert.equal(retained.chatDeleted, false);
    assert.equal(retained.chatArchived, true);

    const draft = await api(base, { deviceId: 'dog-001' });
    assert.equal((await archive(draft.id)).status, 409);
    assert.equal((await remove(draft.id)).status, 204);
    assert.equal((await fetch(chatUrl(draft.id))).status, 404);

    const pending = await api(base, { deviceId: 'dog-001' });
    const lifecycleStore = await openStore(DATABASE_URL);
    try {
      for (const phase of ['active', 'dispatch_unknown']) {
        await lifecycleStore.save({ ...pending, phase });
        assert.equal((await remove(pending.id)).status, 409);
        assert.equal((await archive(pending.id)).status, 409);
        assert.ok((await api(base)).chats.some(item => item.id === pending.id));
      }
      for (let index = 0; index < 50; index++) {
        const row = { id: 'paging-' + index, deviceId: 'dog-001', phase: 'dispatch_unknown', draft: {} };
        await lifecycleStore.create(row);
        await lifecycleStore.checkpointDispatch(row, {});
      }
    } finally { await lifecycleStore.close(); }
    const taskPage = await api('/api/tasks?deviceId=dog-001');
    assert.equal(taskPage.tasks.length, 50);
    assert.equal(taskPage.nextOffset, 50);
    assert.ok(!taskPage.tasks.some(item => item.chatId === first.id));
    const olderTasks = await api('/api/tasks?deviceId=dog-001&offset=' + taskPage.nextOffset);
    assert.ok(olderTasks.tasks.some(item => item.chatId === first.id && item.chatArchived));
  } finally {
    await app.close();
  }
});

test('MQTT mutation is not queued for replay and closing settles pending requests', { skip: !DATABASE_URL }, async () => {
  const broker = createBroker();
  const listener = createServer(broker.handle);
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  let gateway;
  let pending;
  try {
    gateway = await openDevice(`mqtt://127.0.0.1:${listener.address().port}`);
    let markPublished;
    const published = new Promise(resolve => { markPublished = resolve; });
    broker.on('publish', packet => {
      if (packet.topic === requestTopic('dog-001')) markPublished(packet);
    });
    pending = assert.rejects(gateway.call('dog-001', 'create', {}), /MQTT 已断开/);
    const packet = await Promise.race([published, setTimeout(1000).then(() => { throw new Error('Missing MQTT command'); })]);
    assert.equal(packet.qos, 0);
    assert.equal(packet.retain, false);
    await gateway.close();
    await pending;
    await assert.rejects(gateway.call('dog-001', 'create', {}), { notSent: true });
  } finally {
    await gateway?.close();
    await pending?.catch(() => {});
    await new Promise(resolve => broker.close(resolve));
    await new Promise(resolve => listener.close(resolve));
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createServer } from 'node:net';
import createBroker from 'aedes';
import pg from 'pg';
import { startDemo } from '../demo.js';
import { parseEvents } from '../ui/stream.js';
import { openStore } from '../backend/store/store.js';
import { openDevice, requestTopic } from '../backend/protocol/adapter.js';
import { openScheduleStore } from '../backend/schedule/schedule-store.js';
import { scheduleWorker } from '../backend/schedule/schedule-worker.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
test('HTTP, PostgreSQL and MQTT simulated devices work together', { skip: !DATABASE_URL }, async t => {
  const config = { DATABASE_URL, PORT: '0', MODEL_BASE_URL: 'http://model.invalid/v1', MODEL_NAME: 'test-model' };
  const realFetch = globalThis.fetch;
  let activeScheduleId;
  const explicit = (...points) => ({ selectors: [{ mode: 'explicit', order: 'as_given', points }] });
  const defaultRoute = { selectors: [{ mode: 'default_route' }] };
  const intents = {
    '当前执行的任务是什么': { intent: 'current_task' },
    '现在连接的设备都有什么，当前这些设备的状态怎么样': { intent: 'device_status', device: { scope: 'all', device_ids: [] } },
    '查两台狗电量': { intent: 'device_battery', device: { scope: 'many', device_ids: ['一号狗', 'dog-002'] } },
    '查所有设备告警': { intent: 'device_alarms', device: { scope: 'all', device_ids: [] } },
    '二号狗现在巡检': { intent: 'create', mode: 'update', route: defaultRoute, timing: 'immediate', device: { scope: 'one', device_ids: ['二号狗'] } },
    '取消所有设备的任务': { intent: 'cancel', target: 'current', device: { scope: 'all', device_ids: [] } },
    '去咖啡店查开关窗': { intent: 'create', mode: 'update', route: explicit('咖啡店'), detection: 'window' },
    '查找咖啡厅': { intent: 'resolve_location', queries: ['咖啡厅'] },
    '现在巡检咖啡厅': { intent: 'create', mode: 'update', route: explicit('咖啡厅'), timing: 'immediate' },
    '立即巡检东门、连廊、咖啡厅': { intent: 'create', mode: 'update', timing: 'immediate', route: explicit('东门', '连廊', '咖啡厅') },
    '执行南区所有点位的巡检': { intent: 'create', mode: 'update', timing: 'immediate', route: { selectors: [{ mode: 'all', filters: { area: ['南区'] } }] } },
    '让一号狗巡检东区和南区全部点位': { intent: 'submit_task', mode: 'new', target_device: { name: '一号狗' },
      route: { selectors: [{ mode: 'all', filters: { area: ['东区', '南区'] } }] } },
    '先去东门，再去连廊，然后去咖啡厅，后面的路线顺序不变': { intent: 'submit_task', mode: 'update',
      route_edit: [{ op: 'move', points: ['东门', '连廊', '咖啡厅'], where: 'front' }] },
    '你是什么模型，你可以做什么': { intent: 'query', queries: [
      { subject: 'assistant', attributes: ['model'] }, { subject: 'capability', attributes: ['skills'] }
    ] },
    '立即执行': { intent: 'create', mode: 'update', timing: 'immediate' },
    '再巡检一次': { intent: 'create', mode: 'update', route: defaultRoute, timing: 'immediate' },
    '默认路线的任务优先级是什么': { intent: 'query', queries: [{ subject: 'route_config', attributes: ['default_priority'] }] },
    '任务中有没有默认路线': { intent: 'query', queries: [{ subject: 'task', ref: { kind: 'current' }, attributes: ['route'] },
      { subject: 'route_config', attributes: ['points'] }] },
    '当前任务的优先级是什么': { intent: 'query', queries: [{ subject: 'task', ref: { kind: 'current' }, attributes: ['priority'] }] },
    '它的当前任务是什么': { intent: 'query', queries: [{ subject: 'task', ref: { kind: 'current' }, attributes: ['name'] }] },
    '当前二号狗的状态是什么': { intent: 'query', queries: [{ subject: 'device', attributes: ['status'], device_scope: { scope: 'named', names: ['二号狗'] } }] },
    '当前一号狗的状态是什么': { intent: 'query', queries: [{ subject: 'device', attributes: ['status'], device_scope: { scope: 'named', names: ['一号狗'] } }] },
    '查这个待确认任务的优先级': { intent: 'query', queries: [{ subject: 'draft', ref: { kind: 'current' }, attributes: ['priority'] }] },
    '查上一个任务的优先级和巡检结果': { intent: 'query', queries: [{ subject: 'task', ref: { kind: 'last' }, attributes: ['priority', 'result'] }] },
    '查上一个任务的状态': { intent: 'query', queries: [{ subject: 'task', ref: { kind: 'last' }, attributes: ['status'] }] },
    '查告警记录': { intent: 'query', queries: [{ subject: 'task', ref: { kind: 'last' }, attributes: ['alarms'] }] },
    '给我看最新一张图片': { intent: 'query', queries: [{ subject: 'task', ref: { kind: 'last' }, attributes: ['images'] }] },
    '从2099年1月1日起每天8点去东门': { intent: 'create_schedule', mode: 'new', route: explicit('东门'),
      recurrence: { cron: '0 8 * * *', timeZone: 'Asia/Shanghai', startsOn: '2099-01-01', endsOn: null } },
    '给我看三张图片': { intent: 'images', limit: 3 }
  };
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url !== config.MODEL_BASE_URL + '/chat/completions') return realFetch(url, options);
    const messages = JSON.parse(options.body).messages;
    const text = messages.at(-1).content;
    if (text === '查找咖啡厅') assert.equal(JSON.parse(messages[1].content).catalog.points, undefined);
    if (text === '现在巡检咖啡厅') assert.equal(JSON.parse(messages[1].content).uiScopeArea, '西区');
    if (text === '现在连接的设备都有什么，当前这些设备的状态怎么样') {
      const context = JSON.parse(messages[1].content).deviceContext;
      assert.equal(context.defaultDeviceId, 'dog-001');
      assert.deepEqual(context.devices.map(device => [device.id, device.lastStatus.state]),
        [['dog-001', 'idle'], ['dog-002', 'busy']]);
      assert.ok(context.devices.every(device => Number.isFinite(Date.parse(device.lastStatus.checkedAt))));
    }
    let intent = intents[text] ?? { intent: 'chat', reply: '可以查询或安排巡检。' };
    if (text === '在这个定时规则的东门后面加连廊') {
      intent = { intent: 'update_schedule', mode: 'update', scheduleId: activeScheduleId,
        route_edit: [{ op: 'insert', points: ['连廊'], where: { after: '东门' } }] };
    }
    if (text === '把这条定时规则改回按南区全部点位') {
      intent = { intent: 'update_schedule', mode: 'update', scheduleId: activeScheduleId,
        route: { selectors: [{ mode: 'all', filters: { area: ['南区'] } }] } };
    }
    if (text === '按之前的点位立即执行') {
      const evidence = messages.find(message => message.content.startsWith('{"recalledMessages":'));
      if (evidence) {
        assert.equal(JSON.parse(evidence.content).recalledMessages[0].text, '去咖啡店查开关窗');
        intent = { intent: 'create', mode: 'update', timing: 'immediate' };
      } else {
        intent = { intent: 'recall', sourceField: 'route' };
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
    const confirm = (session, choice = 'submit') => ({ type: 'confirm', id: session.pending.id, choice, draft_id: session.pending.draftId ?? null, draft_version: session.pending.draftVersion ?? 0 });
    const scheduleDraft = await chat(first, '从2099年1月1日起每天8点去东门');
    assert.equal(scheduleDraft.reply.card.kind, 'schedule');
    assert.match(scheduleDraft.reply.card.details.recurrence, /每天 08:00/);
    const beforeScheduleCount = (await api('/api/schedules')).schedules.filter(item => item.device_id === 'dog-001').length;
    const activated = await action(first, confirm(scheduleDraft.session, 'activate_schedule'));
    assert.match(activated.reply.text, /已确认定时规则/);
    assert.equal(activated.session.taskId, undefined);
    const afterSchedules = (await api('/api/schedules')).schedules.filter(item => item.device_id === 'dog-001');
    assert.equal(afterSchedules.length, beforeScheduleCount + 1);
    assert.equal(afterSchedules[0].version, 1);
    activeScheduleId = afterSchedules[0].id;
    const fixedRule = await chat(first, '在这个定时规则的东门后面加连廊');
    assert.equal(fixedRule.reply.card.details.fixedRoute, true);
    assert.deepEqual(fixedRule.reply.card.details.routeDiff.added, ['连廊']);
    assert.match((await action(first, confirm(fixedRule.session, 'activate_schedule'))).reply.text, /已确认定时规则/);
    const scheduler = await openScheduleStore(DATABASE_URL);
    try {
      await scheduleWorker(scheduler, { call: () => assert.fail('the test rule is scheduled for 2099') }).tick();
    } finally {
      await scheduler.close();
    }
    const dynamicRule = await chat(first, '把这条定时规则改回按南区全部点位');
    assert.equal(dynamicRule.reply.card.details.dynamicRoute, true);
    assert.deepEqual(dynamicRule.reply.card.details.points, ['南门', '停车区']);
    assert.match((await action(first, confirm(dynamicRule.session, 'activate_schedule'))).reply.text, /已确认定时规则/);
    assert.match((await action(first, { type: 'device_status' })).reply.text, /空闲/);
    assert.match((await action(second, { type: 'device_status' })).reply.text, /任务中/);
    const external = await chat(second, '当前任务的优先级是什么');
    assert.match(external.reply.text, /二号狗.*外部任务.*高（设备回报）/);
    assert.deepEqual(external.session.tasks, []);
    assert.match((await api('/api/device-overview?deviceId=dog-002')).text, /任务中.*外部任务.*高（设备回报）/);
    const focus = await api(base, { deviceId: 'dog-001' });
    await chat(focus, '当前二号狗的状态是什么');
    assert.match((await chat(focus, '它的当前任务是什么')).reply.text, /二号狗.*外部任务/);
    await chat(focus, '当前一号狗的状态是什么');
    assert.match((await chat(focus, '它的当前任务是什么')).reply.text, /一号狗当前空闲/);
    await chat(focus, '当前二号狗的状态是什么');
    await api(base + '/' + focus.id + '?resetQueryFocus=1');
    assert.match((await chat(focus, '它的当前任务是什么')).reply.text, /一号狗当前空闲/);
    const cross = await api(base, { deviceId: 'dog-001' });
    const crossProposal = await chat(cross, '二号狗现在巡检');
    assert.equal(crossProposal.reply.card.deviceId, 'dog-002');
    const all = await chat(cross, '现在连接的设备都有什么，当前这些设备的状态怎么样');
    assert.match(all.reply.text, /一号狗：空闲[\s\S]*二号狗：任务中/);
    assert.equal(all.session.pending.id, crossProposal.reply.card.id);
    assert.match((await chat(cross, '查两台狗电量')).reply.text, /一号狗：电量 86%[\s\S]*二号狗：电量 72%/);
    assert.match((await chat(cross, '查所有设备告警')).reply.text, /一号狗：暂无告警[\s\S]*二号狗：暂无告警/);
    const rejectedCancel = await chat(cross, '取消所有设备的任务');
    assert.match(rejectedCancel.reply.text, /需要指定一台设备/);
    assert.equal(rejectedCancel.session.pending.id, crossProposal.reply.card.id);
    const incompleteDraft = await action(cross, { type: 'select_area', area: '东区' });
    assert.equal(incompleteDraft.reply.card, undefined);
    assert.equal(incompleteDraft.session.pending.id, crossProposal.reply.card.id);
    const crossDispatch = await action(cross, confirm(crossProposal.session));
    assert.equal(crossDispatch.session.deviceId, 'dog-001');
    assert.equal(crossDispatch.session.tasks[0].deviceId, 'dog-002');
    assert.equal(crossDispatch.session.draft.area, undefined);
    const crossList = (await api('/api/tasks?deviceId=dog-002')).tasks.find(task => task.chatId === cross.id);
    assert.equal(crossList.chatDeviceId, 'dog-001');
    assert.equal(crossList.command.points.length, crossProposal.reply.card.details.points.length);
    const crossCancel = await action(cross, { type: 'cancel_request', taskId: crossList.id });
    assert.equal(crossCancel.reply.card.deviceId, 'dog-002');
    assert.equal((await action(cross, confirm(crossCancel.session, 'cancel'))).session.tasks[0].status, 'canceled');
    const preview = await action(second, { type: 'default_route', draft_id: null, target_device: 'dog-002' });
    assert.match(preview.reply.card.hint, /优先级/);
    const deviceCurrent = (await chat(second, '当前执行的任务是什么')).reply.text;
    assert.match(deviceCurrent, /模拟预置任务/);
    assert.doesNotMatch(deviceCurrent, /existing-task/);
    assert.match((await action(second, confirm(preview.session))).reply.text, /已排队/);
    const cancellation = await action(second, { type: 'cancel_request' });
    assert.match((await action(second, confirm(cancellation.session, 'cancel'))).reply.text, /已取消/);

    assert.match((await action(first, { type: 'select_area', area: '东区' })).reply.text, /点位/);
    const coffeeDraft = await chat(first, '去咖啡店查开关窗');
    assert.match(coffeeDraft.reply.text, /核对巡检任务/);
    for (let turn = 0; turn < 8; turn++) await chat(first, '请说明可用操作');
    const turnId = 'integration-dispatch-turn';
    const drafted = await chat(first, '按之前的点位立即执行');
    assert.equal(drafted.session.taskId, undefined);
    assert.equal(drafted.reply.card, undefined);
    assert.match(drafted.reply.text, /没有变化/);
    assert.equal(drafted.session.pending.id, coffeeDraft.reply.card.id);
    assert.equal(drafted.session.pending.expiresAt - drafted.session.pending.createdAt, 90_000);
    assert.ok(drafted.session.pending.expiresAt > Date.now());
    const draftRead = await chat(first, '查这个待确认任务的优先级');
    assert.match(draftRead.reply.text, /普通（默认）/);
    assert.equal(draftRead.session.pending.id, drafted.session.pending.id);
    assert.deepEqual(draftRead.session.draft, drafted.session.draft);
    const dispatch = { action: confirm(drafted.session), turnId };
    const dispatchResponse = await fetch(`http://127.0.0.1:${app.server.address().port}${base}/${first.id}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(dispatch)
    });
    const dispatchEvents = [];
    for await (const event of parseEvents(dispatchResponse.body)) dispatchEvents.push(event);
    const created = dispatchEvents.at(-1).data;
    const firstTask = created.session.tasks[0];
    const livePlatformTask = await chat(first, '当前任务的优先级是什么');
    assert.match(livePlatformTask.reply.text, /一号狗.*本平台任务.*普通（设备回报）/);
    assert.doesNotMatch(livePlatformTask.reply.text, /本平台没有对应记录/);
    const dispatched = dispatchEvents.findIndex(event => event.type === 'task_dispatched');
    assert.ok(dispatched >= 0 && dispatched < dispatchEvents.findIndex(event => event.type === 'delta'));
    assert.equal(dispatchEvents[dispatched].data.id, firstTask.id);
    assert.equal(dispatchEvents[dispatched].data.taskId, firstTask.taskId);
    const repeated = await api(base + '/' + first.id, dispatch);
    assert.equal(repeated.assistantMessageId, created.assistantMessageId);
    assert.equal(repeated.session.tasks[0].id, firstTask.id);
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
    assert.equal(task.taskId, firstTask.taskId);
    assert.equal(task.command.points[0].pointId, 'p1');
    const completionDeadline = Date.now() + 5500;
    let observed;
    do {
      observed = (await api(base + '/' + first.id)).session.tasks.find(item => item.id === firstTask.id);
      if (observed.status === 'completed') break;
      await setTimeout(80);
    } while (Date.now() < completionDeadline);
    assert.equal(observed.status, 'completed', 'simulator MQTT event reached PostgreSQL without a device status query');
    const defaults = await chat(first, '默认路线的任务优先级是什么');
    assert.match(defaults.reply.text, /默认路线（共 8 个点位）的任务优先级默认为：普通/);
    const interpretations = await chat(first, '任务中有没有默认路线');
    assert.match(interpretations.reply.text, /一号狗当前空闲，没有进行中的任务[\s\S]*默认路线（共 8 个点位）/);
    assert.doesNotMatch(interpretations.reply.text, /[0-9a-f]{8}/);
    const savedResult = await chat(first, '查上一个任务的优先级和巡检结果');
    assert.match(savedResult.reply.text, /普通（默认）.*第 1 站模拟检测完成/);
    assert.deepEqual(savedResult.session.tasks[0].summary.prioritySnapshot, { priority: 'normal', priority_source: 'default' });
    assert.match((await chat(first, '查上一个任务的状态')).reply.text, /已完成/);
    assert.equal((await api('/api/tasks?deviceId=dog-001')).tasks.find(item => item.chatId === first.id).status, 'completed');
    assert.match((await chat(first, '查告警记录')).reply.text, /暂无告警/);
    assert.equal((await chat(first, '给我看最新一张图片')).reply.images.length, 1);
    const imageChoice = (await chat(first, '给我看三张图片')).reply.queryOptions[0];
    const { label: _label, ...option } = imageChoice;
    assert.match((await action(first, { type: 'query_selection', ...option })).reply.text, /共拍摄 1 张/);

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
    assert.equal(restored.session.tasks[0].id, firstTask.id);
    assert.equal(restored.session.tasks[0].status, 'completed');
    assert.ok(restored.messages.length >= 12);
    const replayAfterRestart = await api(base + '/' + first.id, dispatch);
    assert.equal(replayAfterRestart.assistantMessageId, created.assistantMessageId);
    assert.equal((await chat(first, '再巡检一次')).reply.card.kind, 'submit');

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
    assert.equal(newest.session.canArchive, true);
    assert.equal(newest.session.canDelete, true);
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
    assert.equal(retained.taskId, firstTask.taskId);
    assert.equal(retained.chatDeleted, false);
    assert.equal(retained.chatArchived, true);

    const draft = await api(base, { deviceId: 'dog-001' });
    const draftView = (await api(base + '/' + draft.id)).session;
    assert.equal(draftView.canArchive, true);
    assert.equal(draftView.canDelete, true);
    assert.equal((await archive(draft.id)).status, 204);
    assert.ok(!(await api(base)).chats.some(item => item.id === draft.id));
    const archivedDraft = (await api(base + '?archived=1')).chats.find(item => item.id === draft.id);
    assert.ok(archivedDraft.archivedAt);
    assert.equal(archivedDraft.canDelete, true);
    assert.deepEqual((await api(base + '/' + draft.id)).session.tasks, []);
    assert.equal((await remove(draft.id)).status, 204);
    assert.equal((await fetch(chatUrl(draft.id))).status, 404);
    assert.ok(!(await api(base + '?archived=1')).chats.some(item => item.id === draft.id));

    const lifecycleStore = await openStore(DATABASE_URL);
    try {
      const pending = await api(base, { deviceId: 'dog-001' });
      await lifecycleStore.checkpointDispatch(pending, {});
      assert.equal((await remove(pending.id)).status, 409);
      assert.equal((await archive(pending.id)).status, 204);
      assert.equal((await remove(pending.id)).status, 409);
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
    assert.equal((await remove(first.id)).status, 204);
    assert.equal((await fetch(chatUrl(first.id))).status, 404);
    assert.equal((await api('/api/tasks?deviceId=dog-001&offset=' + taskPage.nextOffset)).tasks
      .find(item => item.chatId === first.id).chatDeleted, true);
    assert.equal((await remove(second.id)).status, 204);

    const routeChat = await api(base, { deviceId: 'dog-001' });
    const outOfScope = await api(base + '/' + routeChat.id, { text: '现在巡检咖啡厅', ui_scope_area: '西区' });
    assert.equal(outOfScope.reply.errorCode, 'POINT_OUT_OF_SCOPE');
    assert.deepEqual(outOfScope.reply.scopeOptions, ['东区']);
    assert.equal(outOfScope.session.draft.route, undefined);
    assert.equal(outOfScope.session.taskDraft.slots.target_device.value.id, 'dog-001');
    const lookup = await chat(routeChat, '查找咖啡厅');
    assert.equal(lookup.reply.locationResults[0].candidates[0].point_id, 'p1');
    const route = await chat(routeChat, '立即巡检东门、连廊、咖啡厅');
    const original = route.reply.card;
    assert.deepEqual(original.details.locations.map(point => point.point_id), ['p2', 'p5', 'p1']);
    assert.equal(original.details.locations[2].query, '咖啡厅');
    assert.equal(original.details.locations[2].match_by, 'alias');
    const alternative = original.details.locations[2].alternatives.find(point => !['p2', 'p5'].includes(point.point_id));
    const replacement = await action(routeChat, { type: 'replace_location', id: original.id, index: 2, pointId: alternative.point_id });
    assert.equal(replacement.reply.card.groupId, original.groupId);
    assert.notEqual(replacement.reply.card.id, original.id);
    assert.deepEqual(replacement.reply.card.details.locations.map(point => point.point_id), ['p2', 'p5', alternative.point_id]);
    assert.deepEqual(replacement.session.tasks, []);
    assert.equal((await fetch(chatUrl(routeChat.id), { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: confirm(route.session) }) })).status, 409);
    const pointDb = new pg.Client({ connectionString: DATABASE_URL });
    await pointDb.connect();
    try {
      await pointDb.query("UPDATE inspection_points SET status='disabled' WHERE point_id=$1", [alternative.point_id]);
      const refused = await action(routeChat, confirm(replacement.session));
      assert.match(refused.reply.text, /已停用/);
      assert.deepEqual(refused.session.tasks, []);
    } finally {
      await pointDb.query("UPDATE inspection_points SET status='enabled' WHERE point_id=$1", [alternative.point_id]);
      await pointDb.end();
    }
    const reviewed = await action(routeChat, { type: 'review_draft' });
    const executed = await action(routeChat, confirm(reviewed.session));
    assert.ok(executed.reply.dispatch);
    const actual = (await api('/api/tasks?deviceId=dog-001')).tasks.find(task => task.chatId === routeChat.id);
    assert.deepEqual(actual.command.points.map(point => point.pointId), ['p2', 'p5', alternative.point_id]);

    const south = await api(base, { deviceId: 'dog-001' });
    const southPreview = await chat(south, '执行南区所有点位的巡检');
    assert.deepEqual(southPreview.reply.card.details.points.map(p => p.name), ['南门', '停车区']);
    const southDb = new pg.Client({ connectionString: DATABASE_URL });
    await southDb.connect();
    try {
      await southDb.query("UPDATE inspection_points SET status='disabled' WHERE point_id='p7'");
      const changed = await action(south, confirm(southPreview.session));
      assert.deepEqual(changed.session.tasks, []);
      assert.match(changed.reply.text, /点位发生变化/);
      assert.deepEqual(changed.reply.card.details.points.map(p => p.name), ['南门']);
      assert.notEqual(changed.reply.card.id, southPreview.reply.card.id);
      assert.equal(changed.reply.card.groupId, southPreview.reply.card.groupId);
    } finally {
      await southDb.query("UPDATE inspection_points SET status='enabled' WHERE point_id='p7'");
      await southDb.end();
    }
    const editChat = await api(base, { deviceId: 'dog-002' });
    const originalEdit = await chat(editChat, '让一号狗巡检东区和南区全部点位');
    const info = await chat(editChat, '你是什么模型，你可以做什么');
    assert.match(info.reply.text, /当前使用的模型：test-model（以配置为准，服务商未返回具体版本）[\s\S]*我可以：巡检/);
    assert.equal(info.session.pending.id, originalEdit.reply.card.id);
    const edited = await chat(editChat, '先去东门，再去连廊，然后去咖啡厅，后面的路线顺序不变');
    const reloaded = await api(base + '/' + editChat.id);
    const order = ['p2', 'p5', 'p1', 'p6', 'p7'];
    assert.deepEqual(reloaded.session.taskDraft.slots.route.value.materialized_points, order);
    assert.equal(edited.reply.card.details.routeDiff.warn, false);
    assert.deepEqual(edited.session.tasks, []);
    const sent = await action(editChat, confirm(edited.session));
    assert.equal(sent.reply.dispatch.deviceId, 'dog-001');
    const record = (await api('/api/tasks?deviceId=dog-001')).tasks.find(task => task.chatId === editChat.id);
    assert.equal(record.chatDeviceId, 'dog-002');
    assert.deepEqual(record.command.points.map(point => point.pointId), order);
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

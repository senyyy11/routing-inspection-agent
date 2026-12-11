import assert from 'node:assert/strict';
import test from 'node:test';
import { createConversations } from '../backend/chat-service.js';
import { catalog } from '../backend/catalog.js';
import { createAgent } from '../agent/pipeline.js';
import { createInterpreter } from '../llm/chat-client.js';

function setup(interpret, answer = action => action === 'device_status'
  ? { state: 'idle' } : { status: 'accepted', taskId: 'new-task' }) {
  const sessions = new Map();
  const messages = [];
  const calls = [];
  const save = async session => sessions.set(session.id, structuredClone(session));
  const store = {
    create: save, save, saveOperation: save, findTurn: async () => [],
    checkpointDispatch: async (_session, _command, _summary, id) => id,
    finishDispatch: async () => {}, observeTask: async () => {},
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
      messages.push({ id, chatId: session.id, role: 'assistant', ...structuredClone(reply) });
      return id;
    }
  };
  const api = createConversations({ store, catalog, runTurn: createAgent(catalog, interpret),
    queryLog: () => {}, device: async (id, action, data) => { calls.push([id, action, data]); return answer(action, id, data); } });
  const send = (chat, input) => api.send(chat.id, input, () => {});
  return { api, send, calls, messages };
}

const leavesStop = { intent: 'create', mode: 'update', points: [{ point: '1号落叶' }], detections: ['leaves'], timing: 'immediate' };
const confirm = (pending, choice = 'submit') => ({ action: { type: 'confirm', id: pending.id, choice, draft_id: pending.draftId ?? pending.draft_id ?? null, draft_version: pending.draftVersion ?? pending.draft_version ?? 0 } });
const fiveWindows = { selectors: [{ mode: 'explicit', points: ['巡检点001-窗户', '巡检点002-窗户', '巡检点003-窗户', '巡检点004-窗户', '巡检点005-窗户'] }] };
const startCrossDevice = { intent: 'submit_task', mode: 'new', target_device: { name: '一号狗' }, route: fiveWindows, detections: ['window'] };
const newOrder = ['巡检点004-窗户', '巡检点002-窗户', '巡检点001-窗户'];
const moveStops = { intent: 'submit_task', mode: 'update', route_edit: [{ op: 'move', points: newOrder, where: 'front' }] };

test('logged contradiction retries once and corrected edit confirms the five reordered stops', async t => {
  const oldOutput = { intent: 'submit_task', mode: 'update',
    route: { selectors: [{ mode: 'explicit', order: 'as_given', points: newOrder }, ...fiveWindows.selectors], exclude: newOrder } };
  const outputs = [startCrossDevice, oldOutput, oldOutput, oldOutput, moveStops];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return Response.json({ choices: [{ message: { content: JSON.stringify(outputs.shift()) } }] });
  });
  const { api, send, calls } = setup(createInterpreter(catalog, { MODEL_BASE_URL: 'https://test.invalid', MODEL_NAME: 'test-model' }));
  const chat = await api.create('dog-002');
  const original = await send(chat, { text: '让一号狗巡检巡检点001-窗户、巡检点002-窗户、巡检点003-窗户、巡检点004-窗户和巡检点005-窗户查窗户' });
  const text = '先去巡检点004-窗户，再去巡检点002-窗户，然后去巡检点001-窗户，后面的路线顺序不变';
  const failed = await send(chat, { text });
  assert.match(failed.reply.text, /你想做什么/);
  assert.equal(requests.length, 3);
  assert.match(requests.at(-1).messages.at(-1).content, /重复站点会自动去重/);
  assert.deepEqual(failed.session.taskDraft, original.session.taskDraft);
  assert.equal(failed.session.pending.id, original.reply.card.id);
  const updated = await send(chat, { text });
  const ids = ['pt-window-004', 'pt-window-002', 'pt-window-001', 'pt-window-003', 'pt-window-005'];
  assert.equal(requests.length, 5);
  assert.equal(updated.session.taskDraft.draft_id, original.session.taskDraft.draft_id);
  assert.equal(updated.session.taskDraft.version, original.session.taskDraft.version + 1);
  assert.deepEqual(updated.session.taskDraft.slots.route.value.previous_points, ['pt-window-001', 'pt-window-002', 'pt-window-003', 'pt-window-004', 'pt-window-005']);
  assert.deepEqual(updated.reply.card.details.locations.map(point => point.point_id), ids);
  assert.deepEqual(updated.reply.card.details.routeDiff, {
    beforeCount: 5, afterCount: 5, added: [], removed: [], reordered: ['巡检点004-窗户', '巡检点002-窗户', '巡检点001-窗户'],
    movedToFront: true, warn: false
  });
  assert.equal(updated.reply.card.deviceId, 'dog-001');
  await assert.rejects(send(chat, confirm(original.session.pending)), { status: 409 });
  assert.equal(calls.some(([, action]) => action === 'create'), false);
  await send(chat, confirm(updated.session.pending));
  const creates = calls.filter(([, action]) => action === 'create');
  assert.deepEqual(creates.map(([id]) => id), ['dog-001']);
  assert.deepEqual(creates[0][2].points.map(point => point.pointId), ids);
  assert.deepEqual(creates[0][2].points.map(point => point.detections), ids.map(() => ['window']));
  assert.deepEqual(creates[0][2].global_detections, []);
});

test('route edit failures and no-ops preserve the confirmation, and route choices expire after an edit', async () => {
  const task = route_edit => ({ intent: 'create', mode: 'update', route_edit });
  const intents = {
    create: { ...startCrossDevice, intent: 'create' },
    noRoute: task([{ op: 'move', points: ['巡检点004-窗户'], where: 'front' }]),
    keep: task([{ op: 'move', points: ['巡检点005-窗户'], where: 'end' }]),
    fail: task([{ op: 'move', points: ['巡检点004-窗户'], where: 'front' }, { op: 'remove', points: ['巡检点006-窗户'] }]),
    ambiguous: task([{ op: 'move', points: ['窗户'], where: 'front' }]),
    offer: task([{ op: 'move', points: ['巡检点006-窗户'], where: 'front' }]),
    duplicate: task([{ op: 'insert', points: ['巡检点004-窗户'], where: 'end' }]),
    replace: { intent: 'create', mode: 'update', route: { selectors: [{ mode: 'explicit', points: newOrder, order: 'as_given' }] }, detections: ['window'] }
  };
  const { api, send, calls } = setup(async ({ text }) => ({ input: intents[text] }));
  const chat = await api.create('dog-002');
  assert.match((await send(chat, { text: 'noRoute' })).reply.text, /还没有路线可以修改/);
  const original = await send(chat, { text: 'create' });
  const same = await send(chat, { text: 'keep' });
  assert.match(same.reply.text, /最后一站.*没有变化/);
  const failed = await send(chat, { text: 'fail' });
  assert.match(failed.reply.text, /第 2 步/);
  assert.equal(failed.session.pending.id, original.reply.card.id);
  const ambiguous = await send(chat, { text: 'ambiguous' });
  assert.deepEqual(ambiguous.reply.routeClarification, { about: 'task', reason: 'ambiguous_ref' });
  assert.deepEqual(ambiguous.reply.slotOptions.map(item => item.label), ['巡检点001-窗户', '巡检点002-窗户', '巡检点003-窗户', '巡检点004-窗户', '巡检点005-窗户', '取消']);
  const offered = await send(chat, { text: 'offer' });
  const [add, cancel] = offered.reply.slotOptions;
  assert.match(offered.reply.text, /加入路线/);
  await send(chat, { action: cancel.action });
  assert.match((await send(chat, { action: add.action })).reply.text, /已过期/);
  const added = await send(chat, { action: (await send(chat, { text: 'offer' })).reply.slotOptions[0].action });
  assert.deepEqual(added.reply.card.details.routeDiff.added, ['巡检点006-窗户']);
  const duplicate = await send(chat, { text: 'duplicate' });
  assert.deepEqual(duplicate.reply.slotOptions.map(item => item.label), ['移到该位置', '保持不变']);
  const moved = await send(chat, { action: duplicate.reply.slotOptions[0].action });
  assert.equal(moved.reply.card.details.locations.at(-1).name, '巡检点004-窗户');
  const replaced = await send(chat, { text: 'replace' });
  assert.equal(replaced.reply.card.details.routeDiff.warn, true);
  assert.deepEqual([replaced.reply.card.details.routeDiff.beforeCount, replaced.reply.card.details.routeDiff.afterCount], [6, 3]);
  assert.equal(calls.some(([, action]) => action === 'create'), false);
});

test('area patrol survives read-only and rejected turns and dispatches exactly the previewed route', async () => {
  const route = { selectors: [{ mode: 'all', filters: { area: ['默认区域1'] } }] };
  const { api, send, calls } = setup(async ({ text }) => ({ input: text === '默认区域1中有哪些点位'
    ? { intent: 'list_locations', area: '默认区域1' } : text === '拒绝'
      ? { intent: 'create', route: { selectors: [{ mode: 'all', filters: { area: ['中区'] } }] }, detections: ['leaves'] }
      : { intent: 'create', route, detections: ['leaves'], timing: 'immediate' } }));
  const chat = await api.create('dog-001');
  const first = await send(chat, { text: '执行默认区域1所有点位的落叶巡检' });
  assert.deepEqual(first.reply.card.details.locations.map(p => p.name), catalog.points.map(p => p.name));
  assert.deepEqual(
    first.reply.card.details.locations.filter(p => p.detections.includes('leaves')).map(p => p.point_id),
    ['pt-leaves-001', 'pt-leaves-002']
  );
  for (const text of ['默认区域1中有哪些点位', '拒绝']) {
    const turn = await send(chat, { text });
    assert.deepEqual(turn.session.draft, first.session.draft);
    assert.equal(turn.session.pending.id, first.session.pending.id);
    assert.doesNotMatch(turn.reply.text, /\bp\d+\b/);
  }
  const last = await send(chat, { text: '执行默认区域1所有点位的落叶巡检' });
  assert.ok(!calls.some(([, action]) => action === 'create'));
  await send(chat, confirm(last.session.pending));
  assert.deepEqual(calls.filter(([, action]) => action === 'create').map(([, , data]) =>
    data.points.map(p => p.pointId)), [catalog.points.map(p => p.point_id)]);
});

test('location clarification pins known stops and waits for user selection', async () => {
  const { api, send, calls } = setup(async () => ({ input: { intent: 'create', timing: 'immediate', area: '默认区域1',
    points: [{ point: '巡检点001-窗户' }, { point: '新建大楼' }], detections: ['window'] } }));
  const chat = await api.create('dog-001');
  const unresolved = await send(chat, { text: '立即巡检默认区域1的巡检点001-窗户和新建大楼查窗户' });
  assert.equal(unresolved.reply.card, undefined);
  assert.equal(unresolved.session.draft.route, undefined);
  assert.equal(unresolved.session.taskDraft.slots.target_device.value.id, 'dog-001');
  assert.equal(unresolved.session.locationChoice.candidateDraft.routeBindings['0:0'].id, 'pt-window-001');
  const choice = unresolved.reply.locationChoice;
  assert.equal(choice.query, '新建大楼');
  assert.ok(choice.candidates.some(candidate => candidate.point_id === 'pt-window-002'));
  const selected = await send(chat, { action: { type: 'choose_location', id: choice.id, pointId: 'pt-window-002' } });
  const ready = selected.reply.card ? selected : await send(chat, { action: selected.reply.slotOptions[0].action });
  assert.deepEqual(ready.reply.card.details.locations.map(point => point.point_id), ['pt-window-001', 'pt-window-002']);
  assert.ok(!calls.some(([, action]) => action === 'create'));
});

test('fleet queries and rejected writes preserve a cross-device confirmation', async () => {
  const intents = {
    '二号狗巡检': { ...leavesStop, device: { scope: 'one', device_ids: ['二号狗'] } },
    '现在连接的设备都有什么，当前这些设备的状态怎么样': { intent: 'device_status', device: { scope: 'all', device_ids: [] } },
    '全部设备巡检': { ...leavesStop, device: { scope: 'all', device_ids: [] } },
    '三号狗状态': { intent: 'device_status', device: { scope: 'one', device_ids: ['三号狗'] } }
  };
  const { api, send, calls } = setup(async ({ text }) => ({ input: intents[text] }), (action, deviceId) => {
    if (action === 'create') return { taskId: 'device-b-task', status: 'queued' };
    if (deviceId === 'dog-001') throw new Error('timeout');
    return { state: 'idle' };
  });
  const chat = await api.create('dog-001');
  const proposal = await send(chat, { text: '二号狗巡检' });
  assert.equal(proposal.reply.card.details.device, '二号狗');
  assert.equal(proposal.session.deviceId, 'dog-001');
  const card = proposal.session.pending;
  const queried = await send(chat, { text: '现在连接的设备都有什么，当前这些设备的状态怎么样' });
  assert.match(queried.reply.text, /一号狗.*状态未确认[\s\S]*二号狗.*空闲/);
  for (const [text, expected] of [['全部设备巡检', /一台设备/], ['三号狗状态', /没找到设备.*三号狗/]]) {
    const rejected = await send(chat, { text });
    assert.match(rejected.reply.text, expected);
    assert.equal(rejected.session.pending.id, card.id);
  }
  assert.equal(queried.session.pending.id, card.id);
  const submitted = await send(chat, confirm(card));
  assert.equal(submitted.reply.dispatch.deviceId, 'dog-002');
  assert.deepEqual(calls.filter(([, action]) => action === 'create').map(([id]) => id), ['dog-002']);
});

test('natural language only prepares a draft and obsolete confirmations cannot dispatch', async () => {
  const { api, send, calls } = setup(async ({ text }) => ({ input: text === '调整优先级'
    ? { intent: 'create', mode: 'update', priority: 'high' } : leavesStop }));
  const chat = await api.create('dog-001');
  const first = await send(chat, { text: '现在去1号落叶查落叶' });
  assert.equal(first.session.pending.kind, 'submit');
  assert.equal(first.session.pending.state, 'proposed');
  assert.equal(first.reply.card.id, first.session.pending.id);
  assert.deepEqual(first.reply.card.details.locations.map(p => p.name), ['巡检点001-落叶']);
  assert.deepEqual(first.reply.card.details.locations[0].detections, ['leaves']);
  assert.deepEqual(first.reply.card.details.global_detections, []);
  const next = await send(chat, { text: '调整优先级' });
  await assert.rejects(send(chat, confirm(first.session.pending)), { status: 409 });
  assert.deepEqual(calls.map(([, action]) => action), ['device_status', 'device_status']);
  const result = await send(chat, confirm(next.session.pending));
  assert.equal(result.reply.dispatch.taskId, 'new-task');
  assert.equal(result.reply.dispatch.status, 'accepted');
  assert.deepEqual(calls.map(([, action]) => action), ['device_status', 'device_status', 'device_status', 'create']);
  assert.equal(calls.at(-1)[2].priority, 'high');
});

test('unknown devices and route-wide detection conflicts are rejected before confirmation', async () => {
  const { api, send, calls } = setup(async ({ text }) => ({ input: {
    intent: 'create', mode: 'update', points: [{ point: '巡检点001-落叶' }], timing: 'immediate', detections: ['window'],
    ...(text === '错设备' && { device: { scope: 'one', device_ids: ['三号狗'] } })
  } }));
  const chat = await api.create('dog-001');
  assert.match((await send(chat, { text: '错设备' })).reply.text, /一号狗.*二号狗/);
  const result = await send(chat, { text: '去巡检点001-落叶查窗户' });
  assert.match(result.reply.text, /巡检点001-落叶.*暂不支持/);
  assert.ok(!result.session.pending);
  assert.deepEqual(calls, []);
});

test('old task fields survive a long exchange and earlier evidence is recalled once', async () => {
  const { api, send, calls } = setup(async ({ text, session, history, evidence }) => {
    if (text === '巡检点001-落叶查落叶') return { input: { intent: 'create', points: [{ point: '巡检点001-落叶' }], detections: ['leaves'] } };
    if (text === '还是最早提到的巡检点001-落叶，明早八点巡两次') {
      assert.deepEqual(session.draft.taskDetections?.point_detections, ['leaves']);
      assert.ok(history.every(message => message.text !== '巡检点001-落叶查落叶'));
      if (!evidence) return { input: { intent: 'recall', query: '巡检点001-落叶' } };
      assert.equal(evidence[0].text, '巡检点001-落叶查落叶');
      return { input: { intent: 'create', mode: 'update', timing: 'scheduled', startAt: '2099-01-01T08:00:00+08:00', count: 2 } };
    }
    return { input: { intent: 'unknown' }, reply: '聊聊别的话。'.repeat(45) };
  });
  const chat = await api.create('dog-001');
  await send(chat, { text: '巡检点001-落叶查落叶' });
  for (let index = 0; index < 24; index++) await send(chat, { text: '其他问题'.repeat(130) });
  const drafted = await send(chat, { text: '还是最早提到的巡检点001-落叶，明早八点巡两次' });
  await send(chat, confirm(drafted.session.pending));
  assert.deepEqual(calls.map(([, action]) => action), ['device_status', 'device_status', 'device_status', 'create']);
  assert.equal(calls.at(-1)[2].points[0].pointId, 'pt-leaves-001');
  assert.deepEqual(calls.at(-1)[2].points[0].detections, ['leaves']);
  assert.deepEqual(calls.at(-1)[2].global_detections, []);
  assert.equal(calls.at(-1)[2].count, 2);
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
    const routed = await send(second, { action: { type: 'default_route', route_id: 'default_1', draft_id: null, target_device: 'dog-001' } });
    const drafted = routed.reply.card ? routed : await send(second, { action: routed.reply.slotOptions[0].action });
    await send(second, confirm(drafted.session.pending));
    assert.deepEqual(calls.map(([, action]) => action), ['device_status', 'device_status', 'create']);
  } finally {
    finishModel();
    await waiting;
  }
});

test('confirmation-like free text cannot write to a device', async () => {
  const { api, send, calls } = setup(async ({ text }) => ({ input: text === '帮我马上派狗去执行'
    ? { intent: 'create' } : leavesStop }));
  const chat = await api.create('dog-001');
  await send(chat, { text: '现在去1号落叶查落叶' });
  await send(chat, { text: '帮我马上派狗去执行' });
  assert.deepEqual(calls.map(([, action]) => action), ['device_status']);
});

test('editing and expiration close a card without writing to the device', async t => {
  t.mock.method(Date, 'now', () => 1000);
  const { api, send, calls } = setup(async () => ({ input: leavesStop }));
  const chat = await api.create('dog-001');
  const first = await send(chat, { text: '现在去1号落叶查落叶' });
  await send(chat, confirm(first.session.pending, 'edit'));
  await assert.rejects(send(chat, confirm(first.session.pending)), { status: 409 });
  const second = await send(chat, { action: { type: 'review_draft' } });
  assert.equal(second.reply.card.expiresAt, 91000);
  Date.now.mock.mockImplementation(() => 91000);
  await assert.rejects(send(chat, confirm(second.session.pending)), { status: 409 });
  assert.deepEqual(calls.map(([, action]) => action), ['device_status', 'device_status']);
});

test('canceling the current external task does not bind it to the chat', async () => {
  const { api, send, calls } = setup(async ({ text }) => ({ input: text === '查当前任务'
    ? { intent: 'current_task' } : { intent: 'cancel', target: 'current', targetTaskId: 'external-A' } }),
  action => action === 'device_status' ? { state: 'busy', taskId: 'external-A', priority: 'normal' } : { status: 'accepted' });
  const chat = await api.create('dog-001');
  await send(chat, { text: '查当前任务' });
  const preview = await send(chat, { text: '取消 external-A' });
  assert.equal(preview.reply.card.taskId, 'external-A');
  assert.equal(calls.length, 2);
  const result = await send(chat, confirm(preview.session.pending, 'cancel'));
  assert.deepEqual(calls.at(-1), ['dog-001', 'cancel', { taskId: 'external-A' }]);
  assert.match(result.reply.text, /已接收取消请求/);
  assert.equal(result.session.taskId, undefined);
});

test('a failed cancellation can be abandoned without sending another device command', async () => {
  const { api, send, calls } = setup(async () => ({ input: leavesStop }),
    action => action === 'device_status' ? { state: 'busy', taskId: 'old', priority: 'normal' } : { status: 'rejected' });
  const chat = await api.create('dog-001');
  const preview = await send(chat, { text: '现在去1号落叶查落叶' });
  const failed = await send(chat, confirm(preview.session.pending, 'interrupt'));
  const id = failed.session.operation.confirmationId;
  const abandoned = await send(chat, { action: { type: 'abandon_operation', id } });
  assert.equal(abandoned.session.operation.abandoned, true);
  assert.deepEqual(abandoned.session.draft, preview.session.draft);
  assert.deepEqual(calls.map(([, action]) => action), ['device_status', 'device_status', 'cancel']);
});

for (const chatDevice of catalog.devices) for (const target of catalog.devices) {
  test(`incomplete task to confirmation matrix ${chatDevice.id} -> ${target.id}`, async () => {
    const { api, send, calls } = setup(async ({ text }) => ({ input: text === '创建'
      ? { intent: 'create', target_device: { name: target.name }, skill: 'patrol' }
      : { intent: 'query', queries: [{ subject: 'device', attributes: ['status'], device_scope: { scope: 'named', names: [target.name] } }] } }));
    const chat = await api.create(chatDevice.id);
    const collecting = await send(chat, { text: '创建' });
    assert.equal(collecting.session.taskDraft.slots.target_device.value.id, target.id);
    assert.equal(calls.length, 0);
    const option = collecting.reply.slotOptions[0].action;
    const queried = await send(chat, { text: '查询' });
    assert.deepEqual(queried.session.taskDraft, collecting.session.taskDraft);
    await assert.rejects(send(chat, { action: { ...option, draft_id: crypto.randomUUID() } }), { status: 409 });
    let ready = await send(chat, { action: option });
    while (!ready.reply.card && ready.reply.slotOptions?.length) {
      ready = await send(chat, { action: ready.reply.slotOptions[0].action });
    }
    assert.equal(ready.reply.card.deviceId, target.id);
    assert.equal(Boolean(ready.reply.card.crossDeviceHint), chatDevice.id !== target.id);
    if (chatDevice.id !== target.id) assert.match(ready.reply.card.options[0].label, new RegExp(target.name));
    assert.equal(calls.filter(([, action]) => action === 'create').length, 0);
    const sent = await send(chat, confirm(ready.session.pending));
    assert.deepEqual(calls.filter(([, action]) => action === 'create').map(([id]) => id), [target.id]);
    assert.equal(sent.session.deviceId, chatDevice.id);
    assert.equal(sent.session.taskDraft, null);
  });
}

test('slot change supersedes old card even if new route is invalid', async () => {
  const { api, send, calls } = setup(async ({ text }) => ({ input: text === 'create' ? leavesStop
    : { intent: 'create', mode: 'update', target_device: { name: '二号狗' }, route: { selectors: [{ mode: 'explicit', points: ['不存在的地方'] }] } } }));
  const chat = await api.create('dog-001');
  const first = await send(chat, { text: 'create' });
  const changed = await send(chat, { text: 'update' });
  assert.equal(changed.session.pending.state, 'superseded');
  await assert.rejects(send(chat, confirm(first.session.pending)), { status: 409 });
  assert.equal(calls.filter(([, action]) => action === 'create').length, 0);
});

test('neutral buttons replay the original wording and reject an old choice', async () => {
  const requests = [];
  const { api, send, calls } = setup(async request => {
    requests.push(request);
    return { input: request.forced_intent ? { intent: 'create', target_device: { name: '一号狗' } } : { intent: 'unknown' } };
  });
  const chat = await api.create('dog-002');
  const neutral = await send(chat, { text: '原始请求' });
  assert.equal(calls.length, 0);
  const action = { type: 'fallback_choice', draft_id: null, fallback_id: neutral.reply.fallback.id, value: 'task' };
  const collecting = await send(chat, { action });
  assert.equal(requests.at(-1).text, '原始请求');
  assert.equal(requests.at(-1).forced_intent, 'task');
  assert.equal(collecting.session.taskDraft.slots.target_device.value.id, 'dog-001');
  assert.match((await send(chat, { action })).reply.text, /已过期/);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { catalog } from '../backend/catalog.js';
import { createAgent } from '../agent/pipeline.js';
import { createInterpreter } from '../llm/chat-client.js';
import { createConversations } from '../backend/chat-service.js';
import { handle, prepareInspection } from '../agent/draft/workflow.js';
import { validRoute } from '../agent/route/route-selector.js';

const sessionFor = (deviceId = 'dog-001') => ({ id: crypto.randomUUID(), deviceId, phase: 'draft', draft: {}, draftVersion: 0 });

test('multi-point explicit route supports per-point detection and intercepts unsupported combinations', async () => {
  const mixedOk = { selectors: [{ mode: 'explicit', order: 'as_given',
    points: [{ point: '105号楼南侧西', detection: '开关窗' }, { point: '东门', detection: '落叶' }] }] };
  assert.equal(validRoute(mixedOk), true);
  const prepared = prepareInspection({ route: mixedOk, timing: 'immediate' }, catalog, 'dog-001');
  assert.equal(prepared.routeError, undefined);
  assert.deepEqual(prepared.command.points.map(p => [p.pointId, p.detections]), [['1-1', ['window']], ['4-3', []]]);
  assert.deepEqual(prepared.command.global_detections, ['leaves']);
  assert.ok(prepared.notices?.some(n => n.code === 'GLOBAL_DETECTION_SCOPE'));

  const mixedBad = { selectors: [{ mode: 'explicit', order: 'as_given',
    points: [{ point: '咖啡厅', detection: '开关窗' }, { point: '东门', detection: '开关窗' }] }] };
  const rejected = prepareInspection({ route: mixedBad, timing: 'immediate' }, catalog, 'dog-001');
  assert.equal(rejected.routeError?.code, 'POINT_DETECTION');
  assert.match(rejected.text, /咖啡厅/);
  assert.match(rejected.text, /东门/);

  const parkingBad = { selectors: [{ mode: 'explicit', order: 'as_given',
    points: [{ point: '105号楼南侧西', detection: '开关窗' }, { point: '东门', detection: '车辆违停' }] }] };
  const parkRejected = prepareInspection({ route: parkingBad, timing: 'immediate' }, catalog, 'dog-001');
  assert.equal(parkRejected.routeError?.code, 'UNSUPPORTED_DETECTION');
  assert.match(parkRejected.text, /车辆违停.*暂不支持/);
});

test('failed detection does not pollute draft while unsupported detection is intercepted immediately', async () => {
  const s1 = sessionFor('dog-001');
  const failed = await handle(s1, { intent: 'create', mode: 'new', detection: '开关窗',
    route: { selectors: [{ mode: 'explicit', points: ['咖啡厅'] }] } }, {}, catalog);
  assert.equal(failed.errorCode, 'POINT_DETECTION');
  assert.equal(s1.draft.taskDetections, undefined);

  const recovered = await handle(s1, { intent: 'create', mode: 'update',
    route: { selectors: [{ mode: 'default_route', route_id: 'default_1' }] }, detections: ['window'] }, {}, catalog);
  assert.equal(recovered.errorCode, undefined);
  assert.ok(recovered.proposal);

  // Unsupported detection (illegal_parking) without route is intercepted immediately
  const s2 = sessionFor('dog-001');
  const blocked = await handle(s2, { intent: 'create', mode: 'new', detection: '车辆违停' }, {}, catalog);
  assert.equal(blocked.errorCode, 'UNSUPPORTED_DETECTION');
  assert.match(blocked.text, /车辆违停.*暂不支持/);
  assert.equal(blocked.proposal, undefined);

  // Replacing a filled route without detection clears old task_detections and prompts for new detection
  const s3 = sessionFor('dog-001');
  const okFire = await handle(s3, { intent: 'create', mode: 'new', detection: '火情',
    route: { selectors: [{ mode: 'explicit', points: ['东门'] }] } }, {}, catalog);
  assert.ok(okFire.proposal);
  const switched = await handle(s3, { intent: 'create', mode: 'update',
    route: { selectors: [{ mode: 'default_route', route_id: 'default_1' }] } }, {}, catalog);
  assert.equal(switched.errorCode, undefined);
  assert.deepEqual(s3.taskDraft.missing, ['task_detections']);
  assert.equal(switched.proposal, undefined);
  assert.ok(switched.slotOptions?.length >= 4);
});

test('pending_change does not swallow model errors and choose_location clears pending_change', async () => {
  const session = sessionFor('dog-001');
  let output = { input: { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'explicit', points: ['咖啡店'] }] }, detections: ['leaves'] } };
  const run = createAgent(catalog, async () => output);
  await run({ session, text: '去咖啡店查落叶', history: [], tools: {} });
  output = { input: { intent: 'create', mode: 'update', change_request: { slot: 'route' } } };
  await run({ session, text: '改一下路线', history: [], tools: {} });
  assert.equal(session.taskDraft.pending_change.slot, 'route');

  output = { error: '模型服务返回 HTTP 401。请检查启动进程是否读取到有效的 API Key。', code: 'MODEL_HTTP_401' };
  const errReply = await run({ session, text: '去东门', history: [], tools: {} });
  assert.match(errReply.text, /401/);
  assert.equal(errReply.requestFailed, true);
  assert.equal(session.taskDraft.pending_change.slot, 'route');

  // Ambiguous route -> choose_location clears pending_change
  output = { input: { intent: 'create', mode: 'update', route: { selectors: [{ mode: 'explicit', points: ['门'] }] } } };
  const amb = await run({ session, text: '去门', history: [], tools: {} });
  assert.ok(amb.locationChoice?.id);
  const picked = await run({ session, text: '东门', history: [], tools: {},
    input: { intent: 'choose_location', id: amb.locationChoice.id, pointId: '4-3' } });
  assert.equal(session.taskDraft.pending_change, undefined);
  assert.deepEqual(session.taskDraft.slots.route.value.materialized_points, ['4-3']);
  assert.ok(picked.proposal || picked.slotOptions?.length);
});

test('clarify with execute_at in known_slots does not misclassify as change_request', async () => {
  const session = sessionFor('dog-001');
  let output = { input: { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'explicit', points: ['咖啡店'] }] }, detections: ['leaves'] } };
  const run = createAgent(catalog, async () => output);
  await run({ session, text: '去咖啡店查落叶', history: [], tools: {} });

  output = { input: { intent: 'clarify', about: 'task', reason: 'missing_slot', slot: 'execute_at', mode: 'update',
    known_slots: { timing: 'scheduled', startAt: '2099-05-01T10:00:00+08:00' } } };
  const updated = await run({ session, text: '明天上午十点', history: [], tools: {} });
  assert.ok(updated.proposal);
  assert.equal(session.taskDraft.pending_change, undefined);
  assert.equal(session.taskDraft.slots.execute_at.value, '2099-05-01T10:00:00+08:00');
});

test('interpret allows mentions from history and draft route stops, and gives each retry a fresh timeout signal', async t => {
  const signals = [];
  let attempt = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    signals.push(options.signal);
    attempt++;
    if (attempt === 1) {
      return Response.json({ choices: [{ message: { content: JSON.stringify({ intent: 'invented' }) } }] });
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      intent: 'submit_task', mode: 'update', route_edit: [{ op: 'move', points: ['东门'], where: 'front' }]
    }) } }] });
  });
  const interpret = createInterpreter(catalog, { MODEL_BASE_URL: 'https://mock.invalid', MODEL_NAME: 'mock' });
  const result = await interpret({
    text: '把第二个点移到最前',
    history: [{ role: 'user', text: '先去咖啡厅再去东门' }],
    draftPointLabels: ['咖啡厅', '东门'],
    session: { deviceId: 'dog-001', draft: {} }
  });
  assert.equal(result.input.intent, 'create');
  assert.deepEqual(result.input.route_edit, [{ op: 'move', points: ['东门'], where: 'front' }]);
  assert.equal(signals.length, 2);
  assert.notEqual(signals[0], signals[1]);

  // Fabricated location still rejected
  attempt = 0;
  globalThis.fetch.mock.mockImplementation(async () => Response.json({
    choices: [{ message: { content: JSON.stringify({
      intent: 'submit_task', mode: 'new', route: { selectors: [{ mode: 'explicit', points: ['月球基地'] }] }
    }) } }]
  }));
  const bad = await interpret({ text: '去巡检', history: [], draftPointLabels: [], session: { deviceId: 'dog-001', draft: {} } });
  assert.equal(bad.input.intent, 'unknown');
});

test('failed confirmation 409 leaves no orphan user message', async () => {
  const sessions = new Map();
  const messages = [];
  const save = async session => sessions.set(session.id, structuredClone(session));
  const store = {
    create: save, save, saveOperation: save, findTurn: async () => [],
    get: async id => structuredClone(sessions.get(id)),
    history: async id => messages.filter(m => m.chatId === id),
    beginTurn: async (id, text, turnId) => {
      const userMessageId = String(messages.length + 1);
      messages.push({ id: userMessageId, chatId: id, role: 'user', turnId, text });
      return { userMessageId };
    },
    commitReply: async (session, reply, turnId) => {
      await save(session);
      const id = String(messages.length + 1);
      messages.push({ id, chatId: session.id, role: 'assistant', turnId, ...reply });
      return id;
    },
    claimConfirmation: async () => false,
    checkpointDispatch: async (_s, _c, _sum, id) => id,
    finishDispatch: async () => {}, observeTask: async () => {}
  };
  const api = createConversations({ store, catalog, runTurn: createAgent(catalog, async () => ({ input: { intent: 'unknown' } })),
    queryLog: () => {}, device: async () => ({ state: 'idle' }) });
  const chat = await api.create('dog-001');
  const routed = await api.send(chat.id, { action: { type: 'default_route', route_id: 'default_1', draft_id: null, target_device: 'dog-001' } });
  const ready = routed.reply.card ? routed : await api.send(chat.id, { action: routed.reply.slotOptions[0].action });
  const beforeCount = messages.length;
  const card = ready.reply.card;
  await assert.rejects(api.send(chat.id, {
    action: { type: 'confirm', id: card.id, choice: 'submit', draft_id: card.draft_id, draft_version: card.draft_version }
  }), { status: 409 });
  assert.equal(messages.length, beforeCount);
});

test('dismissing a submit card clears the draft and POINT_DETECTION gives primary error first with contextual actions', async () => {
  const sessions = new Map();
  const messages = [];
  const save = async session => sessions.set(session.id, structuredClone(session));
  const store = {
    create: save, save, saveOperation: save, findTurn: async () => [],
    get: async id => structuredClone(sessions.get(id)),
    history: async id => messages.filter(m => m.chatId === id),
    beginTurn: async (id, text, turnId) => {
      const userMessageId = String(messages.length + 1);
      messages.push({ id: userMessageId, chatId: id, role: 'user', turnId, text });
      return { userMessageId };
    },
    commitReply: async (session, reply, turnId) => {
      await save(session);
      const id = String(messages.length + 1);
      messages.push({ id, chatId: session.id, role: 'assistant', turnId, ...reply });
      return id;
    },
    claimConfirmation: async (session, id) => {
      const pending = sessions.get(session.id).pending;
      if (pending?.id !== id || pending.state !== 'proposed') return false;
      await save(session);
      return true;
    },
    checkpointDispatch: async (_s, _c, _sum, id) => id,
    finishDispatch: async () => {}, observeTask: async () => {}
  };
  let nextOutput = {
    intent: 'create', mode: 'new', target_device: { name: '二号狗' },
    route: { selectors: [{ mode: 'explicit', points: ['105号楼南侧西'] }] },
    detections: ['window']
  };
  const api = createConversations({
    store, catalog, runTurn: createAgent(catalog, async () => ({ input: nextOutput })),
    queryLog: () => {}, device: async () => ({ state: 'idle' })
  });
  const chat = await api.create('dog-001');
  const first = await api.send(chat.id, { text: '让二号狗去105号楼南侧西查开关窗' });
  const card = first.reply.card;
  const dismissed = await api.send(chat.id, {
    action: { type: 'confirm', id: card.id, choice: 'dismiss', draft_id: card.draft_id, draft_version: card.draft_version }
  });
  assert.match(dismissed.reply.text, /已撤回/);
  assert.equal(dismissed.session.taskDraft, null);
  assert.deepEqual(dismissed.session.draft, {});

  nextOutput = {
    intent: 'create', mode: 'new', target_device: { name: '一号狗' }, detection: '开关窗',
    route: { selectors: [{ mode: 'explicit', points: ['咖啡厅'] }] }
  };
  const mismatch = await api.send(chat.id, { text: '让一号狗去咖啡厅查开关窗' });
  assert.doesNotMatch(mismatch.reply.text, /已放弃|已记录|还需要/);
  assert.ok(mismatch.reply.text.startsWith('咖啡厅暂不支持开关窗检测'));
  assert.ok(mismatch.reply.slotOptions.length >= 2);

  // Clicking the window-supported points option selects window-capable stops for dog-001
  const altOption = mismatch.reply.slotOptions.find(o => o.label.includes('支持开关窗'));
  assert.ok(altOption);
  const altStep = await api.send(chat.id, { action: altOption.action });
  const confirmedAlt = altStep.reply.card
    ? altStep
    : await api.send(chat.id, { action: altStep.reply.slotOptions[0].action });
  assert.ok(confirmedAlt.reply.card);
  assert.equal(confirmedAlt.reply.card.deviceId, 'dog-001');
  assert.equal(confirmedAlt.reply.card.details.locations.length, 9);
  assert.ok(confirmedAlt.reply.card.details.locations.every(p => p.capabilities.includes('window')));
});

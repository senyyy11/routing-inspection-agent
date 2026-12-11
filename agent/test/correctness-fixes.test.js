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
    points: [
      { point: '巡检点001-窗户', detection: '窗户' },
      { point: '巡检点001-落叶', detection: '落叶' },
      { point: '巡检点001-车位', detection: '车位' }
    ] }] };
  assert.equal(validRoute(mixedOk), true);
  const prepared = prepareInspection({ route: mixedOk, timing: 'immediate' }, catalog, 'dog-001');
  assert.equal(prepared.routeError, undefined);
  assert.deepEqual(
    prepared.command.points.map(p => [p.pointId, p.detections]),
    [['pt-window-001', ['window']], ['pt-leaves-001', ['leaves']], ['pt-parking-001', ['parking']]]
  );
  assert.deepEqual(prepared.command.global_detections, []);

  // Custom catalog with a global detection verifies GLOBAL_DETECTION_SCOPE notice
  const globalCatalog = structuredClone(catalog);
  globalCatalog.detectionCatalog = {
    ...catalog.detectionCatalog,
    smoke: { code: 'smoke', name: '烟雾检测', scope: 'global', enabled: true, defaultOn: false }
  };
  globalCatalog.detections = { ...catalog.detections, smoke: '烟雾检测' };
  const globalPrepared = prepareInspection({
    route: { selectors: [{ mode: 'explicit', order: 'as_given',
      points: [{ point: '巡检点001-窗户', detection: 'window' }, { point: '001起点', detection: 'smoke' }] }] },
    timing: 'immediate'
  }, globalCatalog, 'dog-001');
  assert.equal(globalPrepared.routeError, undefined);
  assert.deepEqual(globalPrepared.command.points.map(p => [p.pointId, p.detections]), [['pt-window-001', ['window']], ['wp-001', []]]);
  assert.deepEqual(globalPrepared.command.global_detections, ['smoke']);
  assert.ok(globalPrepared.notices?.some(n => n.code === 'GLOBAL_DETECTION_SCOPE'));

  const mixedBad = { selectors: [{ mode: 'explicit', order: 'as_given',
    points: [{ point: '001起点', detection: '窗户' }, { point: '002途径点', detection: '窗户' }] }] };
  const rejected = prepareInspection({ route: mixedBad, timing: 'immediate' }, catalog, 'dog-001');
  assert.equal(rejected.routeError?.code, 'POINT_DETECTION');
  assert.match(rejected.text, /001起点/);
  assert.match(rejected.text, /002途径点/);

  const unknownBad = { selectors: [{ mode: 'explicit', order: 'as_given',
    points: [{ point: '巡检点001-窗户', detection: '窗户' }, { point: '002途径点', detection: '车辆违停' }] }] };
  const unknownRejected = prepareInspection({ route: unknownBad, timing: 'immediate' }, catalog, 'dog-001');
  assert.equal(unknownRejected.routeError?.code, 'UNSUPPORTED_DETECTION');
  assert.match(unknownRejected.text, /暂不支持「车辆违停」/);
});

test('failed detection does not pollute draft while unsupported detection is intercepted immediately', async () => {
  const s1 = sessionFor('dog-001');
  const failed = await handle(s1, { intent: 'create', mode: 'new', detection: '窗户',
    route: { selectors: [{ mode: 'explicit', points: ['001起点'] }] } }, {}, catalog);
  assert.equal(failed.errorCode, 'POINT_DETECTION');
  assert.equal(s1.draft.taskDetections, undefined);

  const recovered = await handle(s1, { intent: 'create', mode: 'update',
    route: { selectors: [{ mode: 'default_route', route_id: 'default_1' }] }, detections: ['window'] }, {}, catalog);
  assert.equal(recovered.errorCode, undefined);
  assert.ok(recovered.proposal);
  const windowPts = recovered.proposal.details.locations.filter(p => p.detections.includes('window'));
  const routinePts = recovered.proposal.details.locations.filter(p => p.detections.length === 0);
  assert.equal(windowPts.length, 6);
  assert.equal(routinePts.length, 5);

  // Unsupported detection without route is intercepted immediately
  const s2 = sessionFor('dog-001');
  const blocked = await handle(s2, { intent: 'create', mode: 'new', detection: '车辆违停' }, {}, catalog);
  assert.equal(blocked.errorCode, 'UNSUPPORTED_DETECTION');
  assert.match(blocked.text, /暂不支持「车辆违停」/);
  assert.equal(blocked.proposal, undefined);

  // Replacing a filled route with an explicit route without detection clears old task_detections and prompts for new detection
  const s3 = sessionFor('dog-001');
  const okFire = await handle(s3, { intent: 'create', mode: 'new', detection: '火情',
    route: { selectors: [{ mode: 'explicit', points: ['001起点'] }] } }, {}, catalog);
  assert.ok(okFire.proposal);
  const switched = await handle(s3, { intent: 'create', mode: 'update',
    route: { selectors: [{ mode: 'explicit', order: 'as_given', points: ['巡检点001-窗户', '巡检点001-落叶', '巡检点001-车位'] }] } }, {}, catalog);
  assert.equal(switched.errorCode, undefined);
  assert.deepEqual(s3.taskDraft.missing, ['task_detections']);
  assert.equal(switched.proposal, undefined);
  assert.ok(switched.slotOptions?.length >= 4);

  // Switching to default_route without detection auto-fills each stop's capability
  const autoDefault = await handle(s3, { intent: 'create', mode: 'update',
    route: { selectors: [{ mode: 'default_route', route_id: 'default_1' }] } }, {}, catalog);
  assert.equal(autoDefault.errorCode, undefined);
  assert.ok(autoDefault.proposal);
  assert.equal(autoDefault.proposal.details.locations.length, 11);
  assert.ok(autoDefault.proposal.details.locations.every(p => p.detections.length === 1));
});

test('pending_change does not swallow model errors and choose_location clears pending_change', async () => {
  const session = sessionFor('dog-001');
  let output = { input: { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'explicit', points: ['001枯叶'] }] }, detections: ['leaves'] } };
  const run = createAgent(catalog, async () => output);
  await run({ session, text: '去001枯叶查落叶', history: [], tools: {} });
  output = { input: { intent: 'create', mode: 'update', change_request: { slot: 'route' } } };
  await run({ session, text: '改一下路线', history: [], tools: {} });
  assert.equal(session.taskDraft.pending_change.slot, 'route');

  output = { error: '模型服务返回 HTTP 401。请检查启动进程是否读取到有效的 API Key。', code: 'MODEL_HTTP_401' };
  const errReply = await run({ session, text: '去002途径点', history: [], tools: {} });
  assert.match(errReply.text, /401/);
  assert.equal(errReply.requestFailed, true);
  assert.equal(session.taskDraft.pending_change.slot, 'route');

  // Ambiguous route -> choose_location clears pending_change
  output = { input: { intent: 'create', mode: 'update', route: { selectors: [{ mode: 'explicit', points: ['途径点'] }] } } };
  const amb = await run({ session, text: '去途径点', history: [], tools: {} });
  assert.ok(amb.locationChoice?.id);
  const picked = await run({ session, text: '002途径点', history: [], tools: {},
    input: { intent: 'choose_location', id: amb.locationChoice.id, pointId: 'wp-002' } });
  assert.equal(session.taskDraft.pending_change, undefined);
  assert.deepEqual(session.taskDraft.slots.route.value.materialized_points, ['wp-002']);
  assert.ok(picked.proposal || picked.slotOptions?.length);
});

test('clarify with execute_at in known_slots does not misclassify as change_request', async () => {
  const session = sessionFor('dog-001');
  let output = { input: { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'explicit', points: ['001枯叶'] }] }, detections: ['leaves'] } };
  const run = createAgent(catalog, async () => output);
  await run({ session, text: '去001枯叶查落叶', history: [], tools: {} });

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
      intent: 'submit_task', mode: 'update', route_edit: [{ op: 'move', points: ['巡检点001-落叶'], where: 'front' }]
    }) } }] });
  });
  const interpret = createInterpreter(catalog, { MODEL_BASE_URL: 'https://mock.invalid', MODEL_NAME: 'mock' });
  const result = await interpret({
    text: '把第二个点移到最前',
    history: [{ role: 'user', text: '先去巡检点001-窗户再去巡检点001-落叶' }],
    draftPointLabels: ['巡检点001-窗户', '巡检点001-落叶'],
    session: { deviceId: 'dog-001', draft: {} }
  });
  assert.equal(result.input.intent, 'create');
  assert.deepEqual(result.input.route_edit, [{ op: 'move', points: ['巡检点001-落叶'], where: 'front' }]);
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
    route: { selectors: [{ mode: 'explicit', points: ['巡检点001-窗户'] }] },
    detections: ['window']
  };
  const api = createConversations({
    store, catalog, runTurn: createAgent(catalog, async () => ({ input: nextOutput })),
    queryLog: () => {}, device: async () => ({ state: 'idle' })
  });
  const chat = await api.create('dog-001');
  const first = await api.send(chat.id, { text: '让二号狗去巡检点001-窗户查窗户' });
  const card = first.reply.card;
  const dismissed = await api.send(chat.id, {
    action: { type: 'confirm', id: card.id, choice: 'dismiss', draft_id: card.draft_id, draft_version: card.draft_version }
  });
  assert.match(dismissed.reply.text, /已撤回/);
  assert.equal(dismissed.session.taskDraft, null);
  assert.deepEqual(dismissed.session.draft, {});

  nextOutput = {
    intent: 'create', mode: 'new', target_device: { name: '一号狗' }, detection: '窗户',
    route: { selectors: [{ mode: 'explicit', points: ['001起点'] }] }
  };
  const mismatch = await api.send(chat.id, { text: '让一号狗去001起点查窗户' });
  assert.doesNotMatch(mismatch.reply.text, /已放弃|已记录|还需要/);
  assert.ok(mismatch.reply.text.startsWith('001起点暂不支持窗户检测'));
  assert.ok(mismatch.reply.slotOptions.length >= 2);

  // Clicking the window-supported points option selects window-capable stops for dog-001
  const altOption = mismatch.reply.slotOptions.find(o => o.label.includes('支持窗户'));
  assert.ok(altOption);
  const altStep = await api.send(chat.id, { action: altOption.action });
  const confirmedAlt = altStep.reply.card
    ? altStep
    : await api.send(chat.id, { action: altStep.reply.slotOptions[0].action });
  assert.ok(confirmedAlt.reply.card);
  assert.equal(confirmedAlt.reply.card.deviceId, 'dog-001');
  assert.equal(confirmedAlt.reply.card.details.locations.length, 6);
  assert.ok(confirmedAlt.reply.card.details.locations.every(p => p.capabilities.includes('window')));
});

test('mergeTaskDraft only emits device-switch prefix when target_device actually changes', async () => {
  let nextOutput = {
    intent: 'create', mode: 'new', target_device: { name: '一号狗' },
    route: { selectors: [{ mode: 'explicit', points: ['巡检点001-窗户'] }] },
    detections: ['window']
  };
  const run = createAgent(catalog, async () => ({ input: nextOutput }));
  const session = { id: 'chat-device-prefix', deviceId: 'dog-001', phase: 'draft', draft: {} };
  await run({ session, text: '让一号狗去巡检点001-窗户查窗户', history: [], tools: {} });

  // Updating another slot while repeating the same device must NOT say "已改为一号狗。"
  nextOutput = { intent: 'create', mode: 'update', target_device: { name: '一号狗' }, priority: 'high' };
  const sameDevice = await run({ session, text: '一号狗优先级改成高', history: [], tools: {} });
  assert.doesNotMatch(sameDevice.text, /已改为一号狗/);

  // Actually switching to 二号狗 MUST say "已改为二号狗。"
  nextOutput = { intent: 'create', mode: 'update', target_device: { name: '二号狗' } };
  const switchedDevice = await run({ session, text: '换成二号狗', history: [], tools: {} });
  assert.match(switchedDevice.text, /已改为二号狗。/);
});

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
    points: [{ point: '咖啡店', detection: '开关窗' }, { point: '东门', detection: '落叶' }] }] };
  assert.equal(validRoute(mixedOk), true);
  const prepared = prepareInspection({ route: mixedOk, timing: 'immediate' }, catalog, 'dog-001');
  assert.equal(prepared.routeError, undefined);
  assert.deepEqual(prepared.command.points.map(p => [p.pointId, p.detection]), [['p1', 'window'], ['p2', 'leaves']]);

  const mixedBad = { selectors: [{ mode: 'explicit', order: 'as_given',
    points: [{ point: '咖啡店', detection: '落叶' }, { point: '东门', detection: '开关窗' }] }] };
  const rejected = prepareInspection({ route: mixedBad, timing: 'immediate' }, catalog, 'dog-001');
  assert.equal(rejected.routeError?.code, 'POINT_DETECTION');
  assert.match(rejected.text, /转角咖啡（仅支持开关窗）/);
  assert.match(rejected.text, /东门（仅支持落叶）/);

  const parkingBad = { selectors: [{ mode: 'explicit', order: 'as_given',
    points: [{ point: '咖啡店', detection: '开关窗' }, { point: '停车区', detection: '车位占用检测' }] }] };
  const parkRejected = prepareInspection({ route: parkingBad, timing: 'immediate' }, catalog, 'dog-001');
  assert.equal(parkRejected.routeError?.code, 'POINT_DETECTION');
  assert.match(parkRejected.text, /停车区暂不支持车位占用检测（该点位仅支持火情检测）/);
});

test('failed detection does not pollute draft while PARK-07 missing-route detection still intercepts on turn 2', async () => {
  const s1 = sessionFor('dog-001');
  const failed = await handle(s1, { intent: 'create', mode: 'new', detection: '落叶',
    route: { selectors: [{ mode: 'explicit', points: ['仓库'] }] } }, {}, catalog);
  assert.equal(failed.errorCode, 'POINT_DETECTION');
  assert.equal(s1.draft.detection, undefined);

  const recovered = await handle(s1, { intent: 'create', mode: 'update',
    route: { selectors: [{ mode: 'default_route' }] } }, {}, catalog);
  assert.equal(recovered.errorCode, undefined);
  assert.ok(recovered.proposal);

  // PARK-07: turn 1 has detection without route, turn 2 supplies 停车区 -> must intercept
  const s2 = sessionFor('dog-001');
  const askRoute = await handle(s2, { intent: 'create', mode: 'new', detection: '车位占用检测' }, {}, catalog);
  assert.equal(s2.draft.detection, '车位占用检测');
  assert.deepEqual(s2.taskDraft.missing, ['route']);
  assert.match(askRoute.text, /路线/);
  const intercepted = await handle(s2, { intent: 'create', mode: 'update',
    route: { selectors: [{ mode: 'explicit', points: ['停车区'] }] } }, {}, catalog);
  assert.equal(intercepted.errorCode, 'POINT_DETECTION');
  assert.equal(intercepted.proposal, undefined);

  // Replacing a filled route without detection clears old top-level detection
  const s3 = sessionFor('dog-001');
  const okFire = await handle(s3, { intent: 'create', mode: 'new', detection: '火情',
    route: { selectors: [{ mode: 'explicit', points: ['仓库'] }] } }, {}, catalog);
  assert.ok(okFire.proposal);
  const switched = await handle(s3, { intent: 'create', mode: 'update',
    route: { selectors: [{ mode: 'default_route' }] } }, {}, catalog);
  assert.equal(switched.errorCode, undefined);
  assert.equal(s3.draft.detection, undefined);
  assert.ok(switched.proposal);
});

test('pending_change does not swallow model errors and choose_location clears pending_change', async () => {
  const session = sessionFor('dog-001');
  let output = { input: { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'explicit', points: ['咖啡店'] }] } } };
  const run = createAgent(catalog, async () => output);
  await run({ session, text: '去咖啡店', history: [], tools: {} });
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
    input: { intent: 'choose_location', id: amb.locationChoice.id, pointId: 'p2' } });
  assert.ok(picked.proposal);
  assert.equal(session.taskDraft.pending_change, undefined);
});

test('clarify with execute_at in known_slots does not misclassify as change_request', async () => {
  const session = sessionFor('dog-001');
  let output = { input: { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'explicit', points: ['咖啡店'] }] } } };
  const run = createAgent(catalog, async () => output);
  await run({ session, text: '去咖啡店', history: [], tools: {} });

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
    history: [{ role: 'user', text: '先去转角咖啡再去东门' }],
    draftPointLabels: ['转角咖啡', '东门'],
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
  const ready = await api.send(chat.id, { action: { type: 'default_route', draft_id: null, target_device: 'dog-001' } });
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
    route: { selectors: [{ mode: 'explicit', points: ['北楼'] }] }
  };
  const api = createConversations({
    store, catalog, runTurn: createAgent(catalog, async () => ({ input: nextOutput })),
    queryLog: () => {}, device: async () => ({ state: 'idle' })
  });
  const chat = await api.create('dog-001');
  const first = await api.send(chat.id, { text: '让二号狗去北楼' });
  const card = first.reply.card;
  const dismissed = await api.send(chat.id, {
    action: { type: 'confirm', id: card.id, choice: 'dismiss', draft_id: card.draft_id, draft_version: card.draft_version }
  });
  assert.match(dismissed.reply.text, /已撤回/);
  assert.equal(dismissed.session.taskDraft, null);
  assert.deepEqual(dismissed.session.draft, {});

  nextOutput = {
    intent: 'create', mode: 'new', target_device: { name: '一号狗' }, detection: '落叶',
    route: { selectors: [{ mode: 'explicit', points: ['停车区'] }] }
  };
  const mismatch = await api.send(chat.id, { text: '让一号狗去停车场做一个落叶检测' });
  assert.doesNotMatch(mismatch.reply.text, /已放弃|已记录|还需要/);
  assert.ok(mismatch.reply.text.startsWith('停车区暂不支持落叶检测（该点位仅支持火情检测）。\n'));
  assert.match(mismatch.reply.text, /东门、南门/);
  assert.deepEqual(mismatch.reply.slotOptions.map(o => o.label), [
    '改查停车区火情', '改去支持落叶的点位', '默认路线', '选择区域'
  ]);

  // Clicking "改去支持落叶的点位" directly generates a confirmation card for 东门 & 南门
  const altAction = mismatch.reply.slotOptions[1].action;
  const confirmedAlt = await api.send(chat.id, { action: altAction });
  assert.ok(confirmedAlt.reply.card);
  assert.deepEqual(confirmedAlt.reply.card.details.locations.map(p => p.point_id), ['p2', 'p6']);
  assert.equal(confirmedAlt.reply.card.deviceId, 'dog-001');
});


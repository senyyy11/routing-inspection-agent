import test from 'node:test';
import assert from 'node:assert/strict';
import { catalog } from '../backend/catalog.js';
import { createAgent } from '../agent/pipeline.js';
import { createInterpreter } from '../llm/chat-client.js';

const route = { selectors: [
  { mode: 'all', filters: { area: ['默认区域1'], detection: ['leaves'] } },
  { mode: 'all', filters: { area: ['默认区域1'], detection: ['parking'] } }
] };
const create = { intent: 'create', mode: 'new', target_device: { name: '一号狗' }, route, detections: ['leaves'] };
const change = slot => ({ intent: 'create', mode: 'update', change_request: { slot } });
const ids = ['pt-leaves-001', 'pt-leaves-002', 'pt-parking-001', 'pt-parking-002', 'pt-parking-003'];

async function setup() {
  const session = { id: crypto.randomUUID(), deviceId: 'dog-002', phase: 'draft', draft: {} };
  let output = { input: create };
  let modelCalls = 0;
  const trace = [];
  const run = createAgent(catalog, async request => {
    modelCalls++;
    if (typeof output === 'function') return output(request);
    return output;
  });
  const send = async (input, text = '原话') => {
    trace.length = 0;
    return run({ session, text, history: [], messageId: 'turn-' + modelCalls, tools: {
      deviceStatus: () => assert.fail('draft collection must not call the device')
    }, input, trace: (event, detail) => trace.push({ event, detail }) });
  };
  const created = await send();
  session.pending = { id: 'existing-card', kind: 'submit', state: 'proposed',
    draftVersion: session.taskDraft.version, deviceId: 'dog-001', details: created.proposal.details,
    expiresAt: Date.now() + 60000 };
  return { session, send, trace, set: value => { output = value; }, count: () => modelCalls };
}

test('pending route change preserves route, version and confirmation and clears after a real edit', async () => {
  const f = await setup();
  const before = structuredClone(f.session);
  const reply = await f.send(change('route'));
  assert.match(reply.text, /当前路线：巡检点001-落叶 → 巡检点002-落叶 → 巡检点001-车位 → 巡检点002-车位 → 巡检点003-车位.*要怎么调整/);
  assert.doesNotMatch(reply.text, /查询信息|draft|point_id/);
  assert.equal(reply.proposal, undefined);
  assert.equal(f.session.taskDraft.version, before.taskDraft.version);
  assert.deepEqual(f.session.taskDraft.slots, before.taskDraft.slots);
  assert.deepEqual(f.session.pending, before.pending);
  assert.equal(f.session.taskDraft.pending_change.slot, 'route');
  const edited = await f.send({ intent: 'create', mode: 'update',
    route_edit: [{ op: 'move', points: ['巡检点002-车位', '巡检点001-车位', '巡检点001-落叶'], where: 'front' }] });
  assert.deepEqual(edited.proposal.routeSnapshot.resolved_points, ['pt-parking-002', 'pt-parking-001', 'pt-leaves-001', 'pt-leaves-002', 'pt-parking-003']);
  assert.equal(f.session.taskDraft.pending_change, undefined);
  assert.equal(f.session.taskDraft.version, before.taskDraft.version + 1);
});

test('pending change prompts every supported slot and cancel preserves the card', async () => {
  const f = await setup();
  for (const [slot, expected, options] of [
    ['execute_at', /当前执行时间：立即执行/, ['立即执行', '指定时间', '不改了']],
    ['target_device', /当前目标设备：一号狗/, ['一号狗', '二号狗', '不改了']],
    ['priority', /当前优先级：普通（默认）/, ['低', '普通', '高', '不改了']]
  ]) {
    const reply = await f.send(change(slot));
    assert.match(reply.text, expected);
    assert.deepEqual(reply.slotOptions.map(option => option.label), options);
    const before = structuredClone(f.session.taskDraft.slots);
    await f.send({ intent: 'cancel_change', draft_id: f.session.taskDraft.draft_id });
    assert.equal(f.session.taskDraft.pending_change, undefined);
    assert.deepEqual(f.session.taskDraft.slots, before);
    assert.equal(f.session.pending.id, 'existing-card');
  }
});

test('pending change survives unrelated inputs and other slot writes', async () => {
  const f = await setup();
  await f.send(change('route'));
  for (const output of [{ input: { intent: 'unknown' } }, { input: { intent: 'chat' }, reply: '闲聊' },
    { input: { intent: 'unknown' }, fallback_reason: 'schema_invalid_after_retry' }]) {
    f.set(output);
    const reply = await f.send();
    assert.match(reply.text, /当前路线.*要怎么调整/);
    assert.equal(f.session.pending.id, 'existing-card');
  }
  f.set({ input: { intent: 'query', queries: [{ subject: 'capability', attributes: ['skills'] }] } });
  await f.send();
  assert.equal(f.session.taskDraft.pending_change.slot, 'route');
  await f.send({ intent: 'create', mode: 'update', route: {
    selectors: [{ mode: 'all', filters: { area: ['不存在区域'], detection: ['window'] } }]
  } });
  assert.equal(f.session.taskDraft.pending_change.slot, 'route');
  await f.send({ intent: 'create', mode: 'update', target_device: { name: '二号狗' } });
  assert.equal(f.session.taskDraft.pending_change.slot, 'route');
  await f.send({ intent: 'create', mode: 'new' });
  assert.equal(f.session.taskDraft.pending_change, undefined);
});

test('equal values and empty updates keep confirmation identity and version', async () => {
  const f = await setup();
  const version = f.session.taskDraft.version;
  for (const input of [
    { intent: 'create', mode: 'update', route },
    { intent: 'create', mode: 'update', route: { selectors: [{ mode: 'explicit', order: 'as_given',
      points: ['巡检点001-落叶', '巡检点002-落叶', '巡检点001-车位', '巡检点002-车位', '巡检点003-车位'] }] } },
    { intent: 'create', mode: 'update', execute_at: 'immediate' },
    { intent: 'create', mode: 'update', priority: 'normal' },
    { intent: 'create', mode: 'update', target_device: { name: '一号狗' } }
  ]) {
    const reply = await f.send(input);
    assert.equal(reply.proposal, undefined);
    assert.match(reply.text, /没有变化/);
    assert.equal(f.session.taskDraft.version, version);
    assert.equal(f.session.pending.id, 'existing-card');
    assert.equal(f.session.pending.state, 'proposed');
    assert.deepEqual(f.session.taskDraft.slots.route.value.materialized_points, ids);
  }
  const empty = await f.send({ intent: 'create', mode: 'update' });
  assert.equal(empty.fallbackReason, 'empty_update');
  assert.deepEqual(empty.fallback.options.map(option => option.label), ['继续修改当前草稿', '查询信息', '新建任务']);
  assert.equal(f.session.taskDraft.version, version);
});

test('contextual fallback continues editing without calling the model and validates stale options', async () => {
  const f = await setup();
  f.set({ input: { intent: 'unknown' } });
  const fallback = await f.send();
  assert.equal(fallback.text, '你想做什么？');
  assert.equal(f.trace.find(event => event.event === 'fallback').detail.reason, 'model_unknown');
  const calls = f.count();
  const choices = await f.send({ intent: 'fallback_choice', ...fallback.fallback.options[0].action });
  assert.equal(f.count(), calls);
  assert.deepEqual(choices.fallback.options.map(option => option.label), ['路线', '时间', '设备', '优先级']);
  const routePrompt = await f.send({ ...choices.fallback.options[0].action, intent: 'fallback_choice' });
  assert.match(routePrompt.text, /当前路线/);
  assert.equal(f.count(), calls);
  assert.match((await f.send({ ...fallback.fallback.options[0].action, intent: 'fallback_choice' })).text, /已过期/);
});

test('missing change target draft returns contextual creation option', async () => {
  const session = { id: 'empty', deviceId: 'dog-002', draft: {}, phase: 'draft' };
  const trace = [];
  const run = createAgent(catalog, async () => ({ input: change('route') }));
  const reply = await run({ session, text: '调整一下路线', history: [], tools: {}, trace: (event, detail) => trace.push({ event, detail }) });
  assert.match(reply.text, /当前没有可以修改的任务/);
  assert.equal(reply.fallbackReason, 'change_request_no_draft');
  assert.equal(session.taskDraft, undefined);
  assert.equal(trace.find(event => event.event === 'fallback').detail.reason, 'change_request_no_draft');
});

test('change request schema retries conflicts once and reports a typed failure reason', async t => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    count++;
    return Response.json({ choices: [{ message: { content: JSON.stringify({ intent: 'submit_task', mode: 'update',
      change_request: { slot: 'route' }, route_edit: [{ op: 'move', points: ['巡检点001-落叶'], where: 'front' }] }) } }] });
  });
  const interpret = createInterpreter(catalog, { MODEL_BASE_URL: 'https://mock.invalid', MODEL_NAME: 'mock' });
  const reply = await interpret({ session: { draft: {} }, text: '调整路线', history: [] });
  assert.equal(count, 2);
  assert.equal(reply.fallback_reason, 'schema_invalid_after_retry');
});

test('typed task clarification requests changes rather than regenerating an existing card', async () => {
  const f = await setup();
  const version = f.session.taskDraft.version;
  f.set({ input: { intent: 'clarify', about: 'task', reason: 'missing_slot', slot: 'route', mode: 'update' } });
  const reply = await f.send();
  assert.match(reply.text, /当前路线.*要怎么调整/);
  assert.equal(reply.proposal, undefined);
  assert.equal(f.session.taskDraft.version, version);
});

test('all documented fallback reasons are emitted explicitly and never use other', async t => {
  const f = await setup();
  const expected = new Set();
  f.set({ input: { intent: 'unknown' } });
  expected.add((await f.send()).fallbackReason);
  expected.add((await f.send({ intent: 'create' })).fallbackReason);
  expected.add((await f.send({ intent: 'create', mode: 'update' })).fallbackReason);
  f.set({ error: '模型请求超时。', code: 'MODEL_TIMEOUT' });
  const failed = await f.send();
  assert.equal(failed.requestFailed, true);
  expected.add(failed.fallbackReason);
  const noDraft = createAgent(catalog, async () => ({ input: change('route') }));
  const empty = await noDraft({ session: { deviceId: 'dog-001', draft: {} }, text: '改路线', history: [], tools: {} });
  expected.add(empty.fallbackReason);
  const invalid = [
    [{ intent: 'clarify', question: '自由文本' }, 'clarify_missing_about'],
    [{ intent: 'invented' }, 'schema_invalid_after_retry'],
    [{ intent: 'submit_task', mode: 'update', route_edit: [] }, 'route_edit_invalid_after_retry']
  ];
  let current;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: JSON.stringify(current) } }] }));
  const parser = createInterpreter(catalog, { MODEL_BASE_URL: 'https://mock.invalid', MODEL_NAME: 'mock' });
  for (const [output, reason] of invalid) {
    current = output;
    const parsed = await parser({ text: '原话', history: [], session: f.session });
    assert.equal(parsed.fallback_reason, reason);
    f.set(parsed);
    expected.add((await f.send()).fallbackReason);
  }
  assert.deepEqual([...expected].sort(), [
    'model_unknown', 'draft_mode_missing', 'empty_update', 'model_call_failed', 'change_request_no_draft',
    'clarify_missing_about', 'schema_invalid_after_retry', 'route_edit_invalid_after_retry'
  ].sort());
});

test('fallback query and new choices preserve the original text and enforce the selected intent', async () => {
  const f = await setup();
  let received;
  f.set({ input: { intent: 'unknown' } });
  let choice = (await f.send(undefined, '需要处理的原话')).fallback.options.find(option => option.label === '查询信息');
  f.set(request => {
    received = request;
    return { input: { intent: 'query', queries: [{ subject: 'capability', attributes: ['skills'] }] } };
  });
  const reply = await f.send({ ...choice.action, intent: 'fallback_choice' });
  assert.equal(received.text, '需要处理的原话');
  assert.equal(received.forced_intent, 'query');
  assert.equal(reply.readonly, false);
  assert.match((await f.send({ ...choice.action, intent: 'fallback_choice' })).text, /已过期/);
  f.set({ input: { intent: 'unknown' } });
  choice = (await f.send(undefined, '另一个原话')).fallback.options.find(option => option.label === '新建任务');
  f.set(request => {
    received = request;
    return { input: { intent: 'create', mode: 'new' } };
  });
  await f.send({ ...choice.action, intent: 'fallback_choice' });
  assert.equal(received.text, '另一个原话');
  assert.equal(received.forced_intent, 'task');
  assert.equal(received.forced_mode, 'new');
});

test('model request cancellation propagates to caller without retry', async t => {
  let count = 0;
  const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    count++;
    assert.equal(options.signal.aborted, false);
    controller.abort(new Error('cancelled by user'));
    throw options.signal.reason;
  });
  const parser = createInterpreter(catalog, { MODEL_BASE_URL: 'https://mock.invalid', MODEL_NAME: 'mock' });
  await assert.rejects(parser({ text: '消息', history: [], session: { draft: {} }, signal: controller.signal }), /cancelled by user/);
  assert.equal(count, 1);
});

test('schedule pending changes and same-value updates keep their card and version', async () => {
  const state = { id: 'schedule-test', deviceId: 'dog-002', phase: 'draft', draft: {} };
  let output = { intent: 'create_schedule', mode: 'new', target_device: { name: '一号狗' }, route, detections: ['leaves'],
    recurrence: { cron: '0 8 * * *', timeZone: 'Asia/Shanghai', startsOn: '2099-01-01', endsOn: null } };
  let proposals = 0;
  const schedules = { enabled: true, async propose(draft) {
    proposals++;
    return { config: { params: draft.params }, details: { device: '一号狗' }, deviceId: draft.deviceId };
  } };
  const run = createAgent(catalog, async () => ({ input: output }), schedules);
  const send = () => run({ session: state, text: '修改定时规则', history: [], tools: {} });
  await send();
  state.pending = { id: 'schedule-card', state: 'proposed', kind: 'schedule' };
  const version = state.taskDraft.version;
  output = { intent: 'create_schedule', mode: 'update', change_request: { slot: 'route' } };
  assert.match((await send()).text, /当前路线/);
  assert.equal(state.taskDraft.version, version);
  output = { intent: 'create_schedule', mode: 'update', route };
  assert.match((await send()).text, /没有变化/);
  assert.equal(state.taskDraft.pending_change, undefined);
  assert.equal(state.taskDraft.version, version);
  assert.equal(state.pending.id, 'schedule-card');
  assert.equal(proposals, 1);
});

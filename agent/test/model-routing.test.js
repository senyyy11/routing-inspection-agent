import assert from 'node:assert/strict';
import test from 'node:test';
import { createInterpreter } from '../llm/chat-client.js';

const env = { MODEL_BASE_URL: 'https://model.invalid', MODEL_NAME: 'mock' };
const request = { text: '给一号狗巡检', history: [], session: { deviceId: 'dog-002', draft: {} } };
const query = { intent: 'query', queries: [{ subject: 'device', ref: { kind: 'current' }, attributes: ['status'] }] };
function fixture(t, outputs) {
  const requests = [], events = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    requests.push(JSON.parse(options.body));
    assert.ok(requests.length <= outputs.length, 'unexpected extra model request');
    const output = outputs[requests.length - 1];
    return Response.json({ model: 'mock/resolved', choices: [{ message: { content: typeof output === 'string' ? output : JSON.stringify(output) } }] });
  });
  const interpret = createInterpreter({ devices: [], detections: [] }, env);
  return { requests, events, run: extra => interpret({ ...request, trace: (event, detail) => events.push({ event, detail }), ...extra }) };
}

test('route and route_edit are mutually exclusive and require update mode', async t => {
  const route_edit = [{ op: 'move', points: ['东门'], where: 'front' }];
  const edit = { intent: 'submit_task', mode: 'update', route_edit };
  const f = fixture(t, [{ ...edit, route: { selectors: [{ mode: 'all' }] } }, { ...edit, mode: 'new' }]);
  assert.equal((await f.run({ text: '把东门提到最前' })).input.intent, 'unknown');
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.events.filter(item => item.event === 'model_validation').map(item => item.detail.code),
    ['MODEL_ROUTE_EDIT', 'MODEL_ROUTE_EDIT']);
});

test('incomplete task aliases retain device, skill and mode without inventing a route', async t => {
  const f = fixture(t, [{ intent: 'submit_task', mode: 'new', target_device: { name: '一号狗' }, skill: 'patrol' }]);
  const { input } = await f.run();
  assert.equal(input.intent, 'create');
  assert.equal(input.mode, 'new');
  assert.equal(input.skill, 'patrol');
  assert.deepEqual(input.target_device, { name: '一号狗' });
  assert.equal(input.route, undefined);
});

test('typed clarify normalizes known slots and never exposes model question', async t => {
  const f = fixture(t, [{ intent: 'clarify', about: 'task', reason: 'missing_slot', slot: 'route', question: '设备已运行。',
    known_slots: { target_device: { name: '一号狗' }, skill: 'patrol', execute_at: 'immediate' } }]);
  const result = await f.run();
  assert.equal(result.input.about, 'task');
  assert.equal(result.input.known_slots.timing, 'immediate');
  assert.deepEqual(result.input.known_slots.target_device, { name: '一号狗' });
  assert.equal(result.input.question, undefined);
  assert.equal(result.reply, '');
});

test('old clarify retries once with validation feedback and logs both outputs', async t => {
  const f = fixture(t, [{ intent: 'clarify', question: '哪条路线？' }, { intent: 'submit_task', skill: 'patrol' }]);
  assert.equal((await f.run()).input.intent, 'create');
  assert.equal(f.requests.length, 2);
  assert.match(f.requests[1].messages.at(-1).content, /about.*reason/);
  assert.equal(f.events.filter(item => item.event === 'model_output').length, 2);
  assert.deepEqual(f.events.filter(item => item.event === 'model_validation').map(item => item.detail.valid), [false, true]);
  assert.equal(f.events.filter(item => item.event === 'model_retry').length, 1);
});

for (const invalid of [{ intent: 'clarify', about: 'task', reason: 'missing_slot', known_slots: { priority: 'invalid' } },
  { intent: 'create', mode: 'guess' }, { intent: 'create', target_device: { ref: 'imagined' } }, 'not JSON']) {
  test(`two invalid outputs return neutral unknown: ${JSON.stringify(invalid)}`, async t => {
    const f = fixture(t, [invalid, invalid]);
    assert.deepEqual((await f.run()).input, { intent: 'unknown' });
    assert.equal(f.requests.length, 2);
  });
}

test('chat alone can carry a reply; unknown cannot', async t => {
  const f = fixture(t, [{ intent: 'chat', reply: '你好' }, { intent: 'unknown', reply: '设备运行中' }]);
  assert.equal((await f.run()).reply, '你好');
  assert.equal((await f.run()).reply, '');
});

test('forced intent rejects the wrong family and forced mode rejects omission', async t => {
  const f = fixture(t, [query, { intent: 'create_schedule', mode: 'new' }, { intent: 'create' }, { intent: 'create', mode: 'update' }]);
  assert.equal((await f.run({ forced_intent: 'submit_task' })).input.intent, 'create_schedule');
  assert.equal((await f.run({ forced_mode: 'update' })).input.mode, 'update');
  assert.equal(f.requests.length, 4);
});

test('forced query cannot be overridden after retry', async t => {
  const f = fixture(t, [{ intent: 'create' }, { intent: 'create_schedule' }]);
  assert.deepEqual((await f.run({ forced_intent: 'query' })).input, { intent: 'unknown' });
});

test('each model request contains task slots, legacy draft and forced choice', async t => {
  const f = fixture(t, [{ intent: 'create', mode: 'update', target_device: { ref: 'focus' } }]);
  const taskDraft = { slots: { target_device: { state: 'filled', value: 'dog-001' } }, missing: ['route'] };
  await f.run({ session: { ...request.session, taskDraft, draft: { count: 2 } }, forced_mode: 'update' });
  const context = JSON.parse(f.requests[0].messages[1].content);
  assert.deepEqual(context.taskDraft, taskDraft);
  assert.deepEqual(context.draft, { count: 2 });
  assert.equal(context.forced_mode, 'update');
});

test('HTTP errors preserve transport behavior without schema retry', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response('secret', { status: 401 }); });
  const result = await createInterpreter({ devices: [], detections: [] }, env)(request);
  assert.equal(result.code, 'MODEL_HTTP_401');
  assert.doesNotMatch(result.error, /secret/);
  assert.equal(calls, 1);
});

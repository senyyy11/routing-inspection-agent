import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgent } from '../agent/pipeline.js';
import { catalog } from '../backend/catalog.js';
import { createDeviceQueryService } from '../backend/device-query-service.js';
import { readQueries } from '../agent/query/readonly-query.js';
import { dispatchPolicy, readDeviceSnapshot } from '../harness/dispatch-policy.js';

const current = { intent: 'query', queries: [{ subject: 'task', ref: { kind: 'current' }, attributes: ['priority'] }] };
const external = { state: 'busy', current_task: { device_task_id: 'external-task-1', origin: 'external', priority: 'high', status: 'running' } };
function setup(raw, intent = current, deviceId = 'dog-002') {
  const session = { id: 'test-chat', deviceId, draft: { count: 2 }, pending: { id: 'test-pending' }, tasks: [] };
  const calls = [];
  const run = createAgent(catalog, async () => ({ input: intent }));
  return { session, calls, answer: text => run({ session, text, history: [], tools: {
    deviceStatus: async id => { calls.push(id); if (raw instanceof Error) throw raw; return raw; },
    readQueryTasks: async () => []
  } }) };
}

test('current priority comes from the device even when the platform has no task', async () => {
  const { answer, calls, session } = setup(external);
  const before = structuredClone(session);
  const reply = await answer('当前任务的优先级是什么');
  assert.match(reply.text, /二号狗.*外部任务.*高（设备回报）/);
  assert.deepEqual(calls, ['dog-002']);
  assert.deepEqual(session, before);
});

test('query clarification does not display unverified model prose', async () => {
  const reply = await setup(external, { intent: 'clarify', question: '目前会话里没有任务记录。' }).answer('当前任务的优先级是什么');
  assert.doesNotMatch(reply.text, /没有任务记录/);
  assert.ok(reply.fallback);
});

test('missing priority, disconnected device and idle are distinct', async () => {
  const reply = await setup({ state: 'busy', current_task: { device_task_id: 'external-task-1', status: 'running' } }).answer('当前任务的优先级');
  assert.match(reply.text, /设备未提供优先级/);
  assert.doesNotMatch(reply.text, /普通|不是本平台/);
  const offline = await setup(new Error('offline')).answer('当前任务的优先级');
  assert.match(offline.text, /无法联系设备/);
  assert.doesNotMatch(offline.text, /没有进行中/);
  const idle = setup({ state: 'idle', current_task: null }, current, 'dog-001');
  assert.match((await idle.answer('当前任务的优先级')).text, /一号狗当前空闲，没有进行中的任务/);
  assert.deepEqual(idle.calls, ['dog-001']);
});

test('device-first fields, exact matching, and queue reconciliation', async () => {
  const row = { platformRunId: 'platform-run', status: 'queued', summary: { route: { selectors: [{ mode: 'default_route' }] },
    prioritySnapshot: { priority: 'normal' }, points: [{ name: '东门', skill: '落叶' }] } };
  const base = { ...external.current_task, origin: undefined, platform_run_id: row.platformRunId, name: '东门巡检' };
  const query = { subject: 'task', ref: { kind: 'current' }, attributes: ['priority', 'route', 'progress'] };
  const trace = [];
  const run = raw => readQueries([query], { catalog, session: { deviceId: 'dog-002' }, tools: {
    deviceStatus: async () => raw, readDeviceTaskMatches: async () => [row]
  }, trace: (event, detail) => trace.push([event, detail]) });
  const matched = await run({ state: 'busy', current_task: { ...base, progress: 42 } });
  assert.match(matched.text, /本平台任务.*高（设备回报）.*东门（平台下发时的记录）.*42%/);
  assert.ok(trace.some(([event, detail]) => event === 'device_reconciliation_warning' && detail.reason === 'priority_mismatch'));
  const fallback = await run({ state: 'busy', current_task: { ...base, priority: null } });
  assert.match(fallback.text, /普通（平台下发时设定）/);
  const similar = await run({ state: 'busy', current_task: { ...base, platform_run_id: 'platform-run2', priority: null, origin: 'platform' } });
  assert.match(similar.text, /没有对应记录.*设备未提供优先级.*设备未提供路线信息/);
  assert.ok(trace.some(([, detail]) => detail.reason === 'platform_task_missing'));
  assert.match((await run({ state: 'idle', current_task: null, pending_tasks: [{ ...base, status: 'queued' }] })).text,
    /当前空闲.*待执行的任务.*东门巡检（本平台已下发）/);
  assert.match((await run({ state: 'idle', current_task: null, pending_tasks: [] })).text, /已下发任务未在设备上找到/);
  assert.ok(trace.some(([, detail]) => detail.reason === 'pending_queue_mismatch'));
  assert.match((await run({ state: 'charging', current_task: null, pending_tasks: [{ ...base, status: 'queued' }] })).text, /正在充电.*待执行任务/);
  assert.match((await run({ state: 'returning', current_task: null })).text, /正在返航/);
  assert.match((await run({ state: 'idle' })).text, /设备没有提供当前任务信息/);
});

test('read-only device focus follows explicit mentions, never a bare current query or a different chat', async () => {
  const reads = [];
  let focus;
  const run = createAgent(catalog, async () => ({ input: current }));
  const ask = (text, deviceId = 'dog-001', useFocus = true) => run({ session: { deviceId }, text, queryFocus: useFocus ? focus : undefined,
    setQueryFocus: id => { focus = id; }, tools: { deviceStatus: async id => { reads.push(id); return id === 'dog-002' ? external : { state: 'idle', current_task: null }; } } });
  await ask('二号狗当前任务');
  await ask('它的当前任务');
  await ask('当前任务');
  await ask('它的当前任务', 'dog-001', false);
  await ask('一号狗当前任务');
  await ask('它的当前任务');
  assert.deepEqual(reads, ['dog-002', 'dog-002', 'dog-001', 'dog-001', 'dog-001', 'dog-001']);
});

test('alternate payload, invalid fields, cache and retry preserve snapshot semantics', async () => {
  let now = Date.parse('2026-11-13T13:00:00Z'), offline = false, attempts = 0;
  const events = [];
  const service = createDeviceQueryService(async () => {
    attempts++;
    if (offline) return new Promise(() => {});
    return { deviceState: 'calibrating', batteryPercent: 70, currentTask: { taskId: 'test-external', origin: 'external', priority: 'high', progress: 'abc' } };
  }, { timeoutMs: 10, retries: 1, ttlMs: 100 }, () => now);
  const read = () => service.read('dog-002', (event, detail) => events.push([event, detail]));
  const first = await read();
  assert.equal(first.state.kind, 'not_provided');
  assert.equal(first.current_task.value.priority.value, 'high');
  assert.equal(first.current_task.value.progress.kind, 'not_provided');
  assert.ok(events.some(([event, detail]) => event === 'device_field_invalid' && detail.value === 'calibrating'));
  assert.ok(events.some(([event]) => event === 'device_snapshot'));
  assert.equal((await read()).freshness, 'cached');
  assert.equal(attempts, 1);
  now += 101;
  offline = true;
  const lost = await read();
  assert.equal(attempts, 3);
  assert.equal(lost.reachable, false);
  assert.equal(lost.current_task.kind, 'not_provided');
  assert.equal(lost.lastKnown.fetched_at, first.fetched_at);
});

test('dispatch policy uses reported priority and permits explicit interrupt when only priority is missing', async () => {
  const known = await readDeviceSnapshot({ deviceStatus: async () => external });
  assert.match(dispatchPolicy(known, 'immediate', 'normal').hint, /更高（设备回报）/);
  const missing = await readDeviceSnapshot({ deviceStatus: async () => ({ state: 'busy', current_task: { device_task_id: 'some-task' } }) });
  const policy = dispatchPolicy(missing, 'immediate', 'normal');
  assert.match(policy.hint, /优先级未知/);
  assert.deepEqual(policy.options.map(option => option.choice), ['submit', 'interrupt']);
  assert.deepEqual(dispatchPolicy({ state: 'busy' }, 'immediate', 'normal').options.map(option => option.choice), ['submit']);
});

test('current device task matches purely by device_task_id and source_id without platform_run_id', async () => {
  const taskId = 'agt_abcdef1234567890abcdef1234567890';
  const row = {
    taskId,
    status: 'running',
    summary: {
      route: { selectors: [{ mode: 'default_route' }] },
      prioritySnapshot: { priority: 'normal' },
      points: [{ name: '转角咖啡', skill: '开关窗' }]
    }
  };
  const query = { subject: 'task', ref: { kind: 'current' }, attributes: ['priority', 'route'] };
  const trace = [];
  const res = await readQueries([query], {
    catalog,
    session: { deviceId: 'dog-001' },
    tools: {
      deviceStatus: async () => ({
        state: 'busy',
        current_task: { device_task_id: taskId, source_id: 'inspection-agent', status: 'running', name: '早巡' }
      }),
      readDeviceTaskMatches: async (_deviceId, ids) => {
        assert.ok(ids.includes(taskId));
        return [row];
      }
    },
    trace: (event, detail) => trace.push([event, detail])
  });
  assert.match(res.text, /本平台任务.*早巡.*普通（平台下发时设定）.*转角咖啡（平台下发时的记录）/);
  assert.ok(trace.some(([event, detail]) => event === 'device_task_match' && detail.status === 'matched'));
});

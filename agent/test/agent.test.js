import assert from 'node:assert/strict';
import test from 'node:test';
import { handle } from '../agent/draft/workflow.js';
import { catalog } from '../backend/catalog.js';
import { taskTools } from '../harness/task-tools.js';
import { DeviceError } from '../backend/protocol/adapter.js';
import { executeConfirmation, issueConfirmation } from '../harness/confirmation-guard.js';
import { createAgent } from '../agent/pipeline.js';

const checkpoints = {
  saveOperation: async () => {}, checkpointDispatch: async (_session, _command, _summary, id) => id,
  claimConfirmation: async () => true, finishDispatch: async () => {}, observeTask: async () => {}
};

const draft = {
  intent: 'create',
  route: { selectors: [{ mode: 'default_route', route_id: 'default_1', route_name: '默认路线' }] },
  detections: ['window'],
  timing: 'immediate'
};

test('an ambiguous cancellation requires choosing among unfinished tasks', async () => {
  const session = { id: 'chat', deviceId: 'dog-001', phase: 'draft', draft: {}, observedTaskId: 'external', tasks: [
    { id: 'a', taskId: 'device-a', status: 'running' },
    { id: 'b', taskId: 'device-b', status: 'queued' },
    { id: 'c', taskId: 'device-c', status: 'completed' }
  ] };
  const result = await handle(session, { intent: 'cancel' }, {}, catalog);
  assert.equal(result.proposal, undefined);
  assert.deepEqual(result.taskChoices.items.map(item => item.id), ['a', 'b']);
  const selected = await handle(session, { intent: 'cancel', selectedTaskId: 'b' }, {}, catalog);
  assert.equal(selected.proposal.taskId, 'device-b');
  assert.equal(selected.proposal.localTaskId, 'b');
});

test('a chat with an unfinished task can propose the next task', async () => {
  const session = { id: 'chat', deviceId: 'dog-001', phase: 'draft', draft: {}, taskId: 'device-a',
    tasks: [{ id: 'a', taskId: 'device-a', status: 'running' }] };
  const result = await handle(session, draft, {}, catalog);
  assert.equal(result.proposal?.kind, 'submit');
});

test('an unknown device result is reported as unconfirmed even when a prior status exists', async () => {
  const session = { deviceId: 'dog-001', tasks: [{ id: 'a', taskId: 'device-a', status: 'running' }] };
  const run = createAgent(catalog, async () => ({ input: { intent: 'query', queries: [
    { subject: 'task', ref: { kind: 'last' }, attributes: ['status'] }
  ] } }));
  const result = await run({ session, text: '当前任务状态', tools: { readTask: async () => ({ status: 'unknown' }) } });
  assert.match(result.text, /设备上已找不到该任务.*最后状态：执行中/);
});
function setup(answer = { state: 'idle' }, configuration = catalog) {
  const session = { id: 'chat', deviceId: 'dog-001', phase: 'draft', draft: {} };
  const calls = [];
  const device = async (_id, action, body) => {
    calls.push([action, body]);
    if (typeof answer === 'function') return answer(action, body);
    if (action === 'cancel') return { status: 'canceled' };
    return action === 'create' ? { taskId: 'task-1', status: 'queued' } : answer;
  };
  const tools = taskTools(session, (action, body) => device(session.deviceId, action, body), checkpoints);
  const finish = async reply => {
    if (reply.proposal) await issueConfirmation(session, reply.proposal, tools);
    return reply;
  };
  const agent = createAgent(configuration);
  const run = async input => finish(await agent({ session, input, tools: { ...tools,
    readTask: (item, name) => device(item.deviceId ?? session.deviceId, name, { taskId: item.taskId }) } }));
  const choose = async choice => finish(await executeConfirmation(session, { id: session.pending.id, choice, draft_id: session.pending.draftId ?? null, draft_version: session.pending.draftVersion ?? 0 }, tools, checkpoints, configuration));
  return { session, calls, run, choose };
}

test('scheduled tasks are sent after rechecking the preview and never offer cancellation', async () => {
  const { run, calls, session, choose } = setup();
  await run({ ...draft, timing: 'scheduled', startAt: '2099-01-01T00:00:00+08:00' });
  assert.deepEqual(calls.map(([action]) => action), ['device_status']);
  const submitted = await choose('submit');
  assert.deepEqual(calls.map(([action]) => action), ['device_status', 'device_status', 'create']);
  assert.equal(calls.at(-1)[1].startAt, '2098-12-31T16:00:00.000Z');
  assert.equal(submitted.dispatch.taskId, 'task-1');
  assert.deepEqual(session.draft, {});
  assert.equal(calls.at(-1)[1].points.length, catalog.defaultRoutes[0].points.length);
  assert.deepEqual(calls.at(-1)[1].points.slice(0, 2).map(p => p.detections), [['window'], ['window']]);
  assert.deepEqual(calls.at(-1)[1].global_detections, []);
});

test('busy dog requires confirmation and rechecks before interrupting', async () => {
  const { run, calls, choose } = setup({ state: 'busy', taskId: 'old', priority: 'high' });
  await run(draft);
  assert.deepEqual(calls.map(([action]) => action), ['device_status']);
  await choose('interrupt');
  assert.deepEqual(calls.map(([action]) => action), ['device_status', 'device_status', 'cancel', 'create']);
  assert.equal(calls[2][1].taskId, 'old');
});

test('an unbound draft can query the selected device’s running task', async () => {
  const { run, calls, session } = setup({ state: 'busy', taskId: 'old', taskName: '预置巡检', priority: 'high' });
  await run(draft);
  const reply = await run({ intent: 'current_task' });
  assert.match(reply.text, /预置巡检.*高/);
  assert.doesNotMatch(reply.text, /old/);
  assert.equal(session.taskId, undefined);
  assert.equal(session.observedTaskId, undefined);
  assert.equal(session.pending.kind, 'submit');
  assert.deepEqual(calls.map(([action]) => action), ['device_status', 'device_status']);
});

test('direct submission delegates scheduling to the dog', async () => {
  const { run, calls, choose } = setup({ state: 'busy', taskId: 'old', priority: 'high' });
  await run(draft);
  await choose('submit');
  assert.deepEqual(calls.map(([action]) => action), ['device_status', 'device_status', 'create']);
  assert.equal(calls.at(-1)[1].dispatchMode, undefined);
});

test('a hold preserves a pending submission without device interaction', async () => {
  const { run, calls, session } = setup();
  await run(draft);
  await run({ intent: 'hold' });
  assert.equal(session.pending.state, 'proposed');
  assert.deepEqual(calls.map(([action]) => action), ['device_status']);
});

test('unsupported point action is rejected before device interaction', async () => {
  const { run, calls } = setup();
  const reply = await run({ intent: 'create', timing: 'immediate', points: [{ point: '巡检点001-落叶', detection: 'window' }] });
  assert.match(reply.text, /暂不支持/);
  assert.equal(calls.length, 0);
});

test('changing point configuration invalidates the prepared command', async () => {
  const configuration = structuredClone(catalog);
  const { run, choose, calls } = setup(undefined, configuration);
  await run(draft);
  configuration.points.find(p => p.id === 'pt-window-001').name = '巡检点001-窗户（已更新）';
  assert.match((await choose('submit')).text, /点位发生变化/);
  assert.deepEqual(calls.map(([action]) => action), ['device_status', 'device_status']);
});

test('completed tasks remain queryable while the chat accepts another proposal', async () => {
  const { run, calls, session } = setup({ status: 'completed' });
  session.tasks = [{ id: 'old', taskId: 'done', status: 'completed' }];
  assert.match((await run({ intent: 'query', queries: [{ subject: 'task', ref: { kind: 'last' }, attributes: ['status'] }] })).text, /已完成/);
  assert.match((await run({ intent: 'cancel', selectedTaskId: 'old' })).text, /已结束/);
  assert.equal((await run(draft)).proposal.kind, 'submit');
  assert.deepEqual(calls.map(([action]) => action), ['device_status']);
});

test('a missing creation receipt cannot trigger a duplicate create', async () => {
  const session = { id: 'chat', deviceId: 'dog-001', phase: 'draft', draft: {} };
  const calls = [];
  const device = async (_id, action) => {
    calls.push(action);
    if (action === 'device_status') return { state: 'idle' };
    throw new Error('timeout');
  };
  const tools = taskTools(session, (action, body) => device(session.deviceId, action, body), {
    ...checkpoints, async checkpointDispatch(saved, command, _summary, id) {
      assert.equal(saved.id, 'chat');
      assert.ok(command.points.length);
      calls.push('checkpoint');
      return id;
    }
  });
  const planned = await handle(session, { ...draft, timing: 'scheduled', startAt: '2099-01-01T00:00:00Z' }, tools, catalog);
  await issueConfirmation(session, planned.proposal, tools);
  const confirmation = { id: session.pending.id, choice: 'submit', draft_id: session.pending.draftId ?? null, draft_version: session.pending.draftVersion ?? 0 };
  assert.match((await executeConfirmation(session, confirmation, tools, checkpoints, catalog)).text, /待核实/);
  assert.equal(session.phase, 'dispatch_unknown');
  await assert.rejects(executeConfirmation(session, confirmation, tools, checkpoints, catalog), { status: 409 });
  assert.deepEqual(calls, ['device_status', 'device_status', 'checkpoint', 'create']);
});

test('higher priority can only be submitted directly and warns about preemption', async () => {
  const { run, choose, session, calls } = setup({ state: 'busy', taskId: 'old', priority: 'low' });
  await run({ ...draft, priority: 'high' });
  assert.match(session.pending.hint, /设备可能会中断/);
  assert.equal(session.pending.mayPreempt, true);
  assert.deepEqual(session.pending.options.map(option => option.choice), ['submit']);
  await assert.rejects(choose('interrupt'), { status: 409 });
  await assert.rejects(choose('edit'), { status: 409 });
  await choose('submit');
  assert.deepEqual(calls.map(([action]) => action), ['device_status', 'device_status', 'create']);
});

test('a changed device snapshot replaces the confirmation in the same card group', async () => {
  let status = { state: 'busy', taskId: 'old', priority: 'normal' };
  const { run, choose, session, calls } = setup(() => status);
  await run(draft);
  const first = session.pending;
  status = { state: 'returning' };
  await choose('interrupt');
  assert.notEqual(session.pending.id, first.id);
  assert.equal(session.pending.groupId, first.groupId);
  assert.deepEqual(session.pending.device_state_at_confirm, status);
  assert.deepEqual(calls.map(([action]) => action), ['device_status', 'device_status']);
});

test('accepted cancellation waits for idle before submitting and reports a subsequent rejection', async () => {
  const busy = { state: 'busy', taskId: 'old', priority: 'normal' };
  let cancelSent = false;
  const { run, choose, calls, session } = setup(action => {
    if (action === 'cancel') {
      cancelSent = true;
      return { status: 'accepted' };
    }
    if (action === 'device_status') return cancelSent ? { state: 'idle' } : busy;
    return { status: 'rejected', reason: '设备拒绝测试任务' };
  });
  await run(draft);
  const reply = await choose('interrupt');
  assert.deepEqual(calls.map(([action]) => action), ['device_status', 'device_status', 'cancel', 'device_status', 'create']);
  assert.match(reply.text, /原任务 old 已停止.*机器狗拒绝.*重试/);
  assert.equal(session.operation.state, 'submit_failed');
});

test('a refused cancellation never creates a new task', async () => {
  const { run, choose, calls } = setup(action => action === 'cancel'
    ? { status: 'rejected' } : { state: 'busy', taskId: 'old', priority: 'normal' });
  await run(draft);
  assert.match((await choose('interrupt')).text, /新任务尚未下发/);
  assert.deepEqual(calls.map(([action]) => action), ['device_status', 'device_status', 'cancel']);
});

test('an accepted cancellation that never stops the dog reaches the deadline without creating', async t => {
  let now = 1000;
  let requested = false;
  t.mock.method(Date, 'now', () => now);
  const { run, choose, calls } = setup(action => {
    if (action === 'cancel') {
      requested = true;
      return { status: 'accepted' };
    }
    if (requested) now += 9000;
    return { state: 'busy', taskId: 'old', priority: 'normal' };
  });
  await run(draft);
  assert.match((await choose('interrupt')).text, /未能确认中断.*新任务尚未下发/);
  assert.deepEqual(calls.map(([action]) => action), ['device_status', 'device_status', 'cancel', 'device_status']);
});

test('unavailable device state blocks movement but the card can be dismissed', async () => {
  const { run, choose, calls, session } = setup(() => { throw new DeviceError('设备回执超时'); });
  await run(draft);
  assert.match(session.pending.hint, /无法获取设备状态/);
  assert.deepEqual(session.pending.options, []);
  await assert.rejects(choose('submit'), { status: 409 });
  await choose('dismiss');
  assert.deepEqual(calls.map(([action]) => action), ['device_status']);
});

test('a confirmed offline preflight returns the task to draft', async () => {
  const session = { phase: 'draft' };
  let recorded;
  const tools = taskTools(session, async () => {
    throw new DeviceError('未发送', { notSent: true });
  }, { ...checkpoints, finishDispatch: async (_chatId, _id, result) => { recorded = result.status; } });
  await assert.rejects(tools.submit({ points: [] }));
  assert.equal(session.phase, 'draft');
  assert.equal(recorded, 'not_sent');
});

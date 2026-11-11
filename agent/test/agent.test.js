import assert from 'node:assert/strict';
import test from 'node:test';
import { handle } from '../core/workflow.js';
import { catalog } from '../backend/catalog.js';
import { taskTools } from '../backend/task-tools.js';
import { DeviceError } from '../backend/device.js';
import { executeConfirmation, issueConfirmation } from '../backend/operations.js';

const checkpoints = { save: async () => {}, checkpointDispatch: async () => {}, claimConfirmation: async () => true };

const draft = {
  intent: 'create', route: 'default', timing: 'immediate'
};
function setup(answer, configuration = catalog) {
  const session = { id: 'chat', deviceId: 'dog-001', phase: 'draft', draft: {} };
  const calls = [];
  const device = async (_id, action, body) => {
    calls.push([action, body]);
    if (action === 'interrupt') return { status: 'interrupted' };
    return action === 'create' ? { taskId: 'task-1', status: 'queued' } : answer;
  };
  const tools = taskTools(session, (action, body) => device(session.deviceId, action, body), checkpoints);
  const finish = reply => {
    if (reply.proposal) issueConfirmation(session, reply.proposal);
    return reply;
  };
  const run = async input => finish(await handle(session, input, tools, configuration));
  const choose = async choice => finish(await executeConfirmation(session, { id: session.pending.id, choice }, tools, checkpoints, configuration));
  return { session, calls, run, choose };
}

test('future tasks are sent immediately with no status query', async () => {
  const { run, calls, session, choose } = setup();
  await run({ ...draft, timing: 'scheduled', startAt: '2099-01-01T00:00:00+08:00' });
  assert.deepEqual(calls, []);
  await choose('submit');
  assert.deepEqual(calls.map(([action]) => action), ['create']);
  assert.equal(calls[0][1].startAt, '2098-12-31T16:00:00.000Z');
  assert.equal(session.taskId, 'task-1');
  assert.equal(calls[0][1].points.length, catalog.defaultRoute.length);
  assert.deepEqual(calls[0][1].points.slice(0, 2).map(p => p.detection), ['window', 'leaves']);
});

test('busy dog requires confirmation and rechecks before interrupting', async () => {
  const { run, calls, choose } = setup({ state: 'busy', taskId: 'old', priority: 'high' });
  await run(draft);
  await choose('submit');
  assert.deepEqual(calls.map(([action]) => action), ['device_status']);
  await choose('interrupt');
  assert.deepEqual(calls.map(([action]) => action), ['device_status', 'device_status', 'interrupt', 'create']);
});

test('an unbound draft can query the selected device’s running task', async () => {
  const { run, calls, session } = setup({ state: 'busy', taskId: 'old', taskName: '预置巡检', priority: 'high' });
  await run(draft);
  const reply = await run({ intent: 'current_task' });
  assert.match(reply.text, /预置巡检.*old.*高/);
  assert.equal(session.taskId, undefined);
  assert.equal(session.observedTaskId, 'old');
  assert.equal(session.pending.kind, 'submit');
  assert.deepEqual(calls.map(([action]) => action), ['device_status']);
});

test('declining interruption sends a queued task', async () => {
  const { run, calls, choose } = setup({ state: 'busy', taskId: 'old', priority: 'high' });
  await run(draft);
  await choose('submit');
  await choose('queue');
  assert.equal(calls.at(-1)[0], 'create');
  assert.equal(calls.at(-1)[1].dispatchMode, 'queue');
});

test('a hold invalidates a pending submission without device interaction', async () => {
  const { run, calls, session } = setup();
  await run(draft);
  await run({ intent: 'hold' });
  assert.equal(session.pending, null);
  assert.deepEqual(calls, []);
});

test('unsupported point action is rejected before device interaction', async () => {
  const { run, calls } = setup();
  const reply = await run({ intent: 'create', timing: 'immediate', points: [{ point: '咖啡店', detection: 'crowd' }] });
  assert.match(reply.text, /暂不支持/);
  assert.equal(calls.length, 0);
});

test('changing point configuration invalidates the prepared command', async () => {
  const configuration = structuredClone(catalog);
  const { run, choose, calls } = setup(undefined, configuration);
  await run(draft);
  configuration.points[0].lat++;
  assert.match((await choose('submit')).text, /配置已变化/);
  assert.deepEqual(calls, []);
});

test('completed sessions remain bound and allow only result queries', async () => {
  const { run, calls, session } = setup({ status: 'completed' });
  Object.assign(session, { taskId: 'done', phase: 'active' });
  await run({ intent: 'status' });
  assert.equal(session.phase, 'completed');
  assert.match((await run(draft)).text, /新建会话/);
  assert.match((await run({ intent: 'cancel' })).text, /只支持/);
  assert.deepEqual(calls.map(([action]) => action), ['status']);
});

test('a missing creation receipt cannot trigger a duplicate create', async () => {
  const session = { id: 'chat', deviceId: 'dog-001', phase: 'draft', draft: {} };
  const calls = [];
  const device = async (_id, action) => {
    calls.push(action);
    throw new Error('timeout');
  };
  const tools = taskTools(session, (action, body) => device(session.deviceId, action, body), {
    ...checkpoints, async checkpointDispatch(saved, command) {
      assert.equal(saved.phase, 'dispatch_unknown');
      assert.ok(command.points.length);
      calls.push('checkpoint');
    }
  });
  const planned = await handle(session, { ...draft, timing: 'scheduled', startAt: '2099-01-01T00:00:00Z' }, tools, catalog);
  issueConfirmation(session, planned.proposal);
  const confirmation = { id: session.pending.id, choice: 'submit' };
  await assert.rejects(executeConfirmation(session, confirmation, tools, checkpoints, catalog));
  assert.equal(session.phase, 'dispatch_unknown');
  await assert.rejects(executeConfirmation(session, confirmation, tools, checkpoints, catalog), { status: 409 });
  assert.deepEqual(calls, ['checkpoint', 'create']);
});

test('a confirmed offline preflight returns the task to draft', async () => {
  const session = { phase: 'draft' };
  const tools = taskTools(session, async () => {
    throw new DeviceError('未发送', { notSent: true });
  }, checkpoints);
  await assert.rejects(tools.submit({ points: [] }));
  assert.equal(session.phase, 'draft');
  assert.deepEqual(tools.observation, { taskId: null, status: 'not_sent' });
});

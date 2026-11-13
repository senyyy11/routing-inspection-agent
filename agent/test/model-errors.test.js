import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgent } from '../core/agent.js';
import { createInterpreter } from '../model/interpret.js';
import { catalog } from '../backend/catalog.js';

const env = { MODEL_BASE_URL: 'https://example.invalid/api/v1', MODEL_NAME: 'test/model', MODEL_API_KEY: 'fake-key' };
const agent = () => createAgent(catalog, createInterpreter(catalog, env));
const input = { text: '去咖啡店巡检', history: [], session: { deviceId: 'dog-001', phase: 'draft', draft: {} }, tools: {} };

test('model HTTP failure preserves the status without exposing provider text', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('upstream payload with fake-key', { status: 401 }));
  const result = await agent()(input);
  assert.match(result.text, /401.*API Key/);
  assert.doesNotMatch(result.text, /fake-key|upstream payload/);
});

test('model HTTP success with invalid intent gets a different error', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: '{"intent":"invented"}' } }]
  }));
  const result = await agent()(input);
  assert.match(result.text, /意图字段不符合/);
});

test('network and output-format errors are distinguished', async t => {
  const run = agent();
  t.mock.method(globalThis, 'fetch', async () => { throw new DOMException('request timed out', 'TimeoutError'); });
  assert.match((await run(input)).text, /超时/);
  globalThis.fetch.mock.mockImplementation(async () => Response.json({
    choices: [{ message: { content: 'here is a non-JSON reply' } }]
  }));
  assert.match((await run(input)).text, /有效的 JSON/);
});

test('valid model output still goes through the workflow', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    model: 'test/resolved-model',
    choices: [{ message: { content: '{"intent":"device_status"}' } }]
  }));
  const result = await agent()({ ...input, tools: {
    deviceStatus: async () => ({ state: 'idle' })
  } });
  assert.equal(result.text, '一号狗：空闲。');
  assert.deepEqual(result.model, { requested: 'test/model', reported: 'test/resolved-model' });
});

test('device scope rejects free text and keeps a pending card', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: '{"intent":"device_status","device":"all"}' } }]
  }));
  const pending = { id: 'pending' };
  const session = { ...input.session, pending };
  const result = await agent()({ ...input, session });
  assert.match(result.text, /请说明.*设备/);
  assert.equal(session.pending, pending);
});

test('invalid model route preserves the effective draft and pending card', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: JSON.stringify({
    intent: 'submit_task', timing: 'immediate', route: { selectors: [{ mode: 'all', points: ['咖啡店'] }] }
  }) } }] }));
  const draft = { route: { selectors: [{ mode: 'default_route' }] } };
  const pending = { id: 'pending' };
  const session = { ...input.session, draft, pending };
  const result = await agent()({ ...input, session });
  assert.match(result.text, /本次修改未生效/);
  assert.equal(session.draft, draft);
  assert.equal(session.pending, pending);
});

test('a greeting uses the model reply without accessing any device tool', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    model: 'test/resolved-model',
    choices: [{ message: { content: '{"intent":"unknown","reply":"你好，我可以帮你安排巡检。"}' } }]
  }));
  const result = await agent()({ ...input, text: '你好' });
  assert.equal(result.text, '你好，我可以帮你安排巡检。');
  assert.equal(result.model.reported, 'test/resolved-model');
});

test('model identity is taken from the API response and configured model', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    model: 'test/resolved-model',
    choices: [{ message: { content: '{"intent":"model_info","reply":"untrusted identity"}' } }]
  }));
  const result = await agent()({ ...input, text: '你是什么模型' });
  assert.match(result.text, /test\/resolved-model/);
  assert.doesNotMatch(result.text, /untrusted/);
});

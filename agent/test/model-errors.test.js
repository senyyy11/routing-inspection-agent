import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgent } from '../agent/pipeline.js';
import { createChatClient, createInterpreter } from '../llm/chat-client.js';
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
  assert.match(result.text, /你是想查询信息，还是下发任务/);
});

test('network and output-format errors are distinguished', async t => {
  const run = agent();
  t.mock.method(globalThis, 'fetch', async () => { throw new DOMException('request timed out', 'TimeoutError'); });
  assert.match((await run(input)).text, /超时/);
  globalThis.fetch.mock.mockImplementation(async () => Response.json({
    choices: [{ message: { content: 'here is a non-JSON reply' } }]
  }));
  assert.match((await run(input)).text, /你是想查询信息，还是下发任务/);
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
  assert.match(result.text, /你是想查询信息，还是下发任务/);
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
  assert.match(result.text, /你想做什么/);
  assert.equal(session.draft, draft);
  assert.equal(session.pending, pending);
});

test('a greeting uses the model reply without accessing any device tool', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    model: 'test/resolved-model',
    choices: [{ message: { content: '{"intent":"chat","reply":"你好，我可以帮你安排巡检。"}' } }]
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

test('assistant and capability queries read provider metadata and skill registry in query order', async t => {
  const modelQuery = { subject: 'assistant', attributes: ['model'] };
  const capability = { subject: 'capability', attributes: ['skills'] };
  for (const [text, queries, model] of [
    ['你是什么模型', [modelQuery], 'provider/model-89abcdef'],
    ['你是什么模型，你可以做什么', [modelQuery, capability], 'provider/model-89abcdef'],
    ['你可以做什么，你是什么模型', [capability, modelQuery], 'provider/model-89abcdef'],
    ['What model are you and what can you do?', [modelQuery, capability]],
    ['你是哪家的模型', [modelQuery], 'https://endpoint.invalid/private']
  ]) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
      model, choices: [{ message: { content: JSON.stringify({ intent: 'query', queries }) } }]
    }));
    const trace = [];
    try {
      const result = await agent()({ ...input, text, trace: (event, detail) => trace.push({ event, detail }),
        tools: { deviceStatus: () => assert.fail('assistant information must never read a device') } });
      const expected = model === 'provider/model-89abcdef'
        ? '当前使用的模型：provider/model-89abcdef。' : '当前使用的模型：test/model（以配置为准，服务商未返回具体版本）。';
      assert.deepEqual(result.text.split('\n'), queries.map(query => query.subject === 'assistant' ? expected : '我可以：巡检。'));
      assert.equal(trace.find(item => item.event === 'model_metadata').detail.modelId, model === 'provider/model-89abcdef' ? model : null);
      assert.equal(result.readonly, true);
    } finally {
      fetch.mock.restore();
    }
  }
});

test('model claims in chat are logged without changing the intent', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    model: 'provider/model', choices: [{ message: { content: '{"intent":"chat","reply":"无法确认具体的底层模型版本。"}' } }]
  }));
  const events = [];
  const result = await agent()({ ...input, text: '你是什么模型', trace: event => events.push(event) });
  assert.equal(result.text, '无法确认具体的底层模型版本。');
  assert.equal(result.kind, 'chat');
  assert.ok(events.includes('chat_self_description'));
});

test('createChatClient sets enable_thinking:false on DashScope JSON calls only', async () => {
  const seen = [];
  const mockFetch = async (_url, init) => {
    seen.push(JSON.parse(init.body));
    return Response.json({ choices: [{ message: { content: '{"intent":"chat","reply":"ok"}' } }] });
  };

  const dashClient = createChatClient({
    MODEL_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    MODEL_NAME: 'qwen3-max',
    MODEL_API_KEY: 'sk-dash'
  }, { fetch: mockFetch });

  await dashClient.complete({ messages: [{ role: 'user', content: 'output JSON' }] });
  await dashClient.complete({ messages: [{ role: 'user', content: 'plain text' }], responseFormat: null });

  const workspaceDashClient = createChatClient({
    MODEL_BASE_URL: 'https://ws123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    MODEL_NAME: 'qwen3-plus',
    MODEL_API_KEY: 'sk-dash'
  }, { fetch: mockFetch });
  await workspaceDashClient.complete({ messages: [{ role: 'user', content: 'output JSON' }] });

  const openRouterClient = createChatClient({
    MODEL_BASE_URL: 'https://openrouter.ai/api/v1',
    MODEL_NAME: 'deepseek/deepseek-v4.1-flash',
    MODEL_API_KEY: 'sk-or'
  }, { fetch: mockFetch });
  await openRouterClient.complete({ messages: [{ role: 'user', content: 'output JSON' }] });

  assert.equal(seen[0].enable_thinking, false);
  assert.equal(seen[1].enable_thinking, undefined);
  assert.equal(seen[2].enable_thinking, false);
  assert.equal(seen[3].enable_thinking, undefined);
});

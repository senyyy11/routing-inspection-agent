import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { catalog } from '../backend/catalog.js';
import { createChatService } from '../backend/chat-service.js';
import { createHttpServer } from '../backend/http.js';
import { createAgent } from '../agent/pipeline.js';
import { createSemanticMatcher } from '../agent/semantic/matcher.js';
import { createInterpreter, createLoopPlanner, createStreamingChat } from '../llm/chat-client.js';
import { createEmbeddingClient } from '../llm/embedding-client.js';
import { validateLoopStep } from '../llm/output-validator.js';
import { assembleLoopSystemPrompt } from '../llm/prompts/index.js';
import { createMetrics } from '../harness/metrics.js';
import { createTurnLogger, readTurnLogs } from '../harness/turn-log.js';
import { createMockVectorFetch } from '../scripts/eval-semantic.js';

function makeSseResponse(chunks) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        const line = typeof chunk === 'string' ? chunk : `data: ${JSON.stringify(chunk)}\n\n`;
        controller.enqueue(encoder.encode(line));
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }
  });
}

function createMemoryBackedStore() {
  const chats = new Map();
  const messages = new Map();
  let nextId = 1;
  return {
    async create(session) {
      chats.set(session.id, structuredClone({ ...session, tasks: [] }));
      messages.set(session.id, []);
    },
    async get(id) {
      return chats.has(id) ? structuredClone(chats.get(id)) : null;
    },
    async list() {
      return [...chats.values()].map(s => structuredClone(s));
    },
    async history(id, limit = 80) {
      return (messages.get(id) ?? []).slice(-limit);
    },
    async beginTurn(id, text, turnId, action, uiScopeArea) {
      const userMessageId = String(nextId++);
      messages.get(id).push({ id: userMessageId, role: 'user', text, body: { text, action, ui_scope_area: uiScopeArea }, turnId });
      return { userMessageId };
    },
    async commitReply(session, message, turnId) {
      chats.set(session.id, structuredClone(session));
      const assistantMessageId = String(nextId++);
      messages.get(session.id).push({ id: assistantMessageId, role: 'assistant', text: message.text, body: message, turnId });
      return assistantMessageId;
    }
  };
}

function parseSseFrames(raw) {
  const frames = [];
  for (const block of raw.split('\n\n')) {
    if (!block.trim()) continue;
    let event = 'message';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    frames.push({ event, data: data ? JSON.parse(data) : null });
  }
  return frames;
}

function dispatchHttp(server, method, url, { body, headers = {}, remoteAddress = '127.0.0.1' } = {}) {
  const normalizedHeaders = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
  );
  return new Promise((resolveResponse, rejectResponse) => {
    const req = Object.assign(new EventEmitter(), {
      method,
      url,
      headers: normalizedHeaders,
      socket: { remoteAddress },
      resume() {},
      iterator() {
        const payload = body !== undefined ? [Buffer.from(JSON.stringify(body), 'utf8')] : [];
        let index = 0;
        return {
          [Symbol.asyncIterator]() { return this; },
          async next() {
            if (index < payload.length) return { value: payload[index++], done: false };
            return { value: undefined, done: true };
          }
        };
      }
    });
    const chunks = [];
    let status = 200;
    const resHeaders = {};
    const res = Object.assign(new EventEmitter(), {
      headersSent: false,
      destroyed: false,
      writableEnded: false,
      setTimeout() {},
      setHeader(k, v) { resHeaders[k.toLowerCase()] = v; },
      writeHead(code, h = {}) {
        status = code;
        this.headersSent = true;
        for (const [k, v] of Object.entries(h)) resHeaders[k.toLowerCase()] = v;
      },
      write(chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
      },
      end(chunk) {
        if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        this.writableEnded = true;
        resolveResponse({ status, headers: resHeaders, body: Buffer.concat(chunks).toString('utf8') });
      },
      destroy(err) {
        this.destroyed = true;
        if (err) rejectResponse(err);
      }
    });
    server.emit('request', req, res);
  });
}

test('validateLoopStep strictly supports tool_calls, finalize, and standard intents (including chat with reply)', () => {
  const toolStep = validateLoopStep({
    thought: '先查设备快照',
    tool_calls: [{ name: 'query_device_snapshot', args: { device: '二号狗' } }]
  });
  assert.equal(toolStep.action, 'tool_calls');
  assert.equal(toolStep.tool_calls.length, 1);
  assert.equal(toolStep.tool_calls[0].name, 'query_device_snapshot');

  const finalStep = validateLoopStep({
    thought: '信息齐全，整理回答',
    action: 'finalize',
    answer: '当前共 8 个点位。'
  });
  assert.equal(finalStep.action, 'finalize');
  assert.equal(finalStep.answer, '当前共 8 个点位。');

  const taskStep = validateLoopStep({
    thought: '一步下单',
    intent: 'submit_task',
    mode: 'new',
    route: { selectors: [{ mode: 'explicit', points: ['咖啡店'] }] },
    detection: 'window',
    execute_at: 'immediate'
  });
  assert.equal(taskStep.action, 'intent');
  assert.equal(taskStep.parsed.intent, 'create');

  // Regression guard: { intent: 'chat', reply: '...' } must classify as standard intent, NOT finalize!
  const chatStep = validateLoopStep({
    thought: '普通问候',
    intent: 'chat',
    reply: '你好，巡检系统已就绪。'
  });
  assert.equal(chatStep.action, 'intent');
  assert.equal(chatStep.parsed.intent, 'chat');

  // Mixed contradictory actions must be rejected
  assert.throws(() => validateLoopStep({
    action: 'finalize',
    answer: 'done',
    intent: 'submit_task'
  }), err => err.code === 'MODEL_LOOP_STEP');

  assert.throws(() => validateLoopStep({
    tool_calls: [{ name: 'list_points', args: {} }],
    action: 'finalize',
    answer: 'conflict'
  }), err => err.code === 'MODEL_LOOP_STEP');

  assert.throws(() => validateLoopStep({
    tool_calls: 'not-an-array'
  }), err => err.code === 'MODEL_TOOL_CALL');
});

test('assembleLoopSystemPrompt integrates dynamic business rules & 3 core principles without hardcoded navigation patches, and createLoopPlanner retries invalid intents once', async () => {
  const assembled = assembleLoopSystemPrompt({
    semanticContext: {
      intents: [{ intent: 'create', score: 0.85 }],
      fewShots: [{ text: '去巡检点001-窗户查窗户', intent: 'create', exampleOutput: { intent: 'submit_task', mode: 'new' } }],
      points: [{ point_id: 'pt-window-001', name: '巡检点001-窗户', region: '默认区域1', aliases: ['1号窗户'], score: 0.8 }],
      detections: [{ code: 'window', label: '窗户检测', score: 0.82 }]
    },
    hasMemory: true,
    availableTools: [{ name: 'list_points', permission: 'read', description: '列出可用点位' }]
  });

  assert.ok(assembled.sections.includes('loop'));
  assert.ok(assembled.sections.includes('semantic_hints'));
  assert.ok(assembled.sections.includes('memory'));
  assert.match(assembled.text, /一步直达业务工作流/);
  assert.match(assembled.text, /自主调工具与条件闭环/);
  assert.match(assembled.text, /当前平台暂无完整的设备能力清单，该能力及清单完整性尚未确认，需以设备侧实际能力为准/);
  assert.doesNotMatch(assembled.text, /导航/, 'loop system prompt must NOT contain hardcoded navigation patches');

  // Verify createLoopPlanner validates mentions on action==='intent' and retries once with error + fewShots
  const capturedBodies = [];
  let attempt = 0;
  const mockFetch = async (_url, init) => {
    attempt++;
    capturedBodies.push(JSON.parse(init.body));
    if (attempt === 1) {
      return Response.json({
        model: 'planner-v1',
        usage: { prompt_tokens: 150, completion_tokens: 25, total_tokens: 175 },
        choices: [{
          message: {
            content: JSON.stringify({
              thought: '误用虚构点位',
              intent: 'submit_task',
              mode: 'new',
              route: { selectors: [{ mode: 'explicit', points: ['虚构楼宇'] }] }
            })
          }
        }]
      });
    }
    return Response.json({
      model: 'planner-v1',
      usage: { prompt_tokens: 210, completion_tokens: 30, total_tokens: 240 },
      choices: [{
        message: {
          content: JSON.stringify({
            thought: '改用语义锚定的巡检点001-窗户',
            intent: 'submit_task',
            mode: 'new',
            route: { selectors: [{ mode: 'explicit', points: ['巡检点001-窗户'] }] },
            detections: ['window'],
            execute_at: 'immediate'
          })
        }
      }]
    });
  };

  const metrics = createMetrics();
  const planner = createLoopPlanner(
    { model: { baseUrl: 'https://model.invalid', name: 'planner-v1', apiKey: '' }, siteTimeZone: 'Asia/Shanghai' },
    { fetch: mockFetch, metrics }
  );
  const traces = [];
  const res = await planner({
    text: '去1号窗户查窗户',
    session: { id: 'retry-loop', deviceId: 'dog-001', phase: 'draft', draft: {} },
    catalog,
    regions: ['默认区域1'],
    semanticContext: {
      intents: [{ intent: 'create', score: 0.8 }],
      fewShots: [{ text: '去巡检点001-窗户查窗户', intent: 'create', exampleOutput: { intent: 'submit_task', mode: 'new' } }],
      anchorTerms: ['巡检点001-窗户', '1号窗户']
    },
    trace: (event, detail) => traces.push({ event, detail })
  });

  assert.equal(res.action, 'intent');
  assert.equal(res.parsed.intent, 'create');
  assert.equal(capturedBodies.length, 2);
  assert.match(capturedBodies[1].messages.at(-1).content, /MODEL_LOCATION_MENTION/);
  assert.match(capturedBodies[1].messages.at(-1).content, /去巡检点001-窗户查窗户/);
  assert.ok(traces.some(t => t.event === 'model_retry'));
  assert.equal(metrics.snapshot().model.retries, 1);
});

test('Scenario 3: simple direct order converges in 1 LLM call via unified loop without extra latency and generates confirmation card', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tjgd-p4-direct-'));
  try {
    const store = createMemoryBackedStore();
    const metrics = createMetrics();
    const logger = createTurnLogger({ directory: dir });
    let modelCalls = 0;
    const capturedBodies = [];
    const mockFetch = async (_url, init) => {
      modelCalls++;
      capturedBodies.push(JSON.parse(init.body));
      return Response.json({
        model: 'fast-model',
        usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
        choices: [{
          message: {
            content: JSON.stringify({
              thought: '用户明确要去1号落叶查落叶，Step 1 直接生成单次巡检提议。',
              intent: 'submit_task',
              mode: 'new',
              route: { selectors: [{ mode: 'explicit', points: ['1号落叶'] }] },
              detections: ['leaves'],
              execute_at: 'immediate'
            })
          }
        }]
      });
    };

    const cfg = { model: { baseUrl: 'https://model.invalid', name: 'fast-model', apiKey: '' }, siteTimeZone: 'Asia/Shanghai' };
    const service = createChatService({
      store,
      device: async () => ({ state: 'idle', battery: 88, current_task: null, pending_tasks: [] }),
      catalog,
      runTurn: createAgent(catalog, createInterpreter(catalog, cfg, { fetch: mockFetch, metrics }), undefined, {
        loopPlanner: createLoopPlanner(cfg, { fetch: mockFetch, metrics }),
        streamingChat: createStreamingChat(cfg, { fetch: mockFetch, metrics }),
        agentConfig: { maxSteps: 4, thinking: 'summary' }
      }),
      mode: 'model',
      modelName: 'fast-model',
      queryLog: logger,
      metrics
    });

    const chat = await service.create('dog-001');
    const turn = await service.send(chat.id, { text: '现在去1号落叶查落叶' });
    await service.drain();

    assert.equal(modelCalls, 1, 'direct order must perform exactly 1 model call');
    assert.equal(turn.reply.card?.kind, 'submit');
    assert.ok(turn.reply.card.details.locations.some(loc => loc.name === '巡检点001-落叶'));
    assert.ok(Array.isArray(turn.reply.thinkingSteps) && turn.reply.thinkingSteps.length >= 1);
    assert.equal(turn.reply.thinkingSteps[0].kind, 'plan');

    // Verify planner received full unified context & prompt
    const sysPrompt = capturedBodies[0].messages[0].content;
    const ctxPayload = JSON.parse(capturedBodies[0].messages[1].content);
    assert.match(sysPrompt, /一步直达业务工作流/);
    assert.match(sysPrompt, /submit_task/);
    assert.equal(ctxPayload.step, 1);
    assert.ok(Array.isArray(ctxPayload.catalog?.devices) && ctxPayload.catalog.devices.length === 2);

    const records = await readTurnLogs(dir);
    assert.equal(records.length, 1);
    assert.equal(records[0].loop?.mode, 'unified');
    assert.equal(records[0].loop?.steps, 1);
    assert.equal(records[0].loop?.toolCalls, 0);

    const snap = metrics.snapshot();
    assert.equal(snap.agent.turns, 1);
    assert.equal(snap.agent.totalSteps, 1);
    assert.equal(snap.agent.toolCalls, 0);
    assert.equal(snap.model.calls, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Scenario 1: multi-question + unrecorded capability inquiry dynamically induces points/detections via list_points and honestly states unconfirmed boundary', async () => {
  const cases = [
    {
      label: 'navigation-capability',
      userText: '现在都有哪些点位可以去检查，以及可以做的检查有什么，是否有导航功能',
      askedFeature: '导航功能'
    },
    {
      label: 'infrared-night-vision-capability',
      userText: '现在可巡检的点位和检查项有哪些，另外能不能红外夜视',
      askedFeature: '红外夜视'
    }
  ];

  for (const tc of cases) {
    const dir = await mkdtemp(join(tmpdir(), `tjgd-cap-${tc.label}-`));
    try {
      const store = createMemoryBackedStore();
      const metrics = createMetrics();
      const logger = createTurnLogger({ directory: dir });
      let step2Observation = null;

      const mockFetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        const ctx = JSON.parse(body.messages[1].content);
        if (ctx.step === 1) {
          return Response.json({
            model: 'planner-v1',
            usage: { prompt_tokens: 200, completion_tokens: 35, total_tokens: 235 },
            choices: [{
              message: {
                content: JSON.stringify({
                  thought: '需要查询当前系统配置的所有可用巡检点位与检测项，再如实回应未登记的软硬件能力。',
                  tool_calls: [{ name: 'list_points', args: {} }]
                })
              }
            }]
          });
        }
        step2Observation = ctx.observations.find(obs => obs.tool === 'list_points');
        const data = step2Observation?.data ?? {};
        const pointNames = (data.points ?? []).map(p => `${p.name}（${p.region}，${p.detection}）`).join('、');
        const detectionLabels = (data.detections ?? []).map(d => d.label).join('、');
        const answer = [
          `当前系统已配置 ${data.count} 个可巡检点位：${pointNames}。`,
          `从现有配置提取的可执行检查项共 ${data.detections?.length ?? 0} 种：${detectionLabels}。`,
          `关于是否具备「${tc.askedFeature}」：现有配置中未记录该能力。当前平台暂无完整的设备能力清单，该能力及清单完整性尚未确认，需以设备侧实际能力为准。`
        ].join('\n');
        return Response.json({
          model: 'planner-v1',
          usage: { prompt_tokens: 320, completion_tokens: 90, total_tokens: 410 },
          choices: [{
            message: {
              content: JSON.stringify({
                thought: '已根据 list_points 真实观测归纳点位与检测项，并正面诚实说明未登记能力边界。',
                action: 'finalize',
                answer
              })
            }
          }]
        });
      };

      const cfg = { model: { baseUrl: 'https://model.invalid', name: 'planner-v1', apiKey: '' }, siteTimeZone: 'Asia/Shanghai' };
      const semanticMatcher = createSemanticMatcher({
        embeddingClient: createEmbeddingClient({}),
        config: { minScore: 0.35, topK: 4 }
      });
      const service = createChatService({
        store,
        device: async () => ({ state: 'idle', battery: 90, current_task: null, pending_tasks: [] }),
        catalog,
        runTurn: createAgent(catalog, createInterpreter(catalog, cfg, { fetch: mockFetch, metrics }), undefined, {
          semanticMatcher,
          loopPlanner: createLoopPlanner(cfg, { fetch: mockFetch, metrics }),
          agentConfig: { maxSteps: 4, thinking: 'summary' }
        }),
        mode: 'model',
        modelName: 'planner-v1',
        queryLog: logger,
        metrics
      });

      const chat = await service.create('dog-001');
      const turn = await service.send(chat.id, { text: tc.userText });
      await service.drain();

      // Tool observation must dynamically provide points, detections, and honest capabilityNote
      assert.ok(step2Observation?.ok, `${tc.label}: list_points observation must succeed`);
      assert.equal(step2Observation.data.count, 15);
      assert.equal(step2Observation.data.detections.length, 4);
      assert.ok(typeof step2Observation.data.capabilityNote === 'string' && step2Observation.data.capabilityNote.includes('火情检测'));

      // Final reply must NOT create a task card and must NOT trigger false-positive factFallback on "15" or "4"
      assert.equal(turn.reply.card, undefined);
      assert.match(turn.reply.text, /巡检点001-窗户/);
      assert.match(turn.reply.text, /窗户检测/);
      assert.match(turn.reply.text, /15 个可巡检点位/);
      assert.match(turn.reply.text, /4 种/);
      assert.ok(turn.reply.text.includes(tc.askedFeature), `${tc.label}: must directly address ${tc.askedFeature}`);
      assert.match(turn.reply.text, /当前平台暂无完整的设备能力清单.*尚未确认/);
      assert.equal(turn.reply.thinkingSteps.some(s => s.title.includes('事实核验回退')), false);
      assert.ok(turn.reply.thinkingSteps.some(s => s.kind === 'tool' && s.title.includes('list_points')));

      const logs = await readTurnLogs(dir);
      assert.equal(logs[0].loop?.mode, 'unified');
      assert.equal(logs[0].loop?.steps, 2);
      assert.equal(logs[0].loop?.toolCalls, 1);
      assert.equal(logs[0].loop?.factFallback, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('Scenario 2: conditional device-check + patrol enters unified loop in both lexical-degraded and vector-hybrid modes, finalizing when busy and generating confirmation card when idle', async () => {
  const userText = '先看一下二号狗的状态，如果二号狗不在任务中，让二号狗现在去巡检点001-落叶和巡检点002-落叶查落叶';
  const modes = [
    { name: 'lexical_degraded', vectorMode: false },
    { name: 'vector_hybrid', vectorMode: true }
  ];

  for (const mode of modes) {
    for (const dogState of ['busy', 'idle']) {
      const dir = await mkdtemp(join(tmpdir(), `tjgd-cond-${mode.name}-${dogState}-`));
      try {
        const store = createMemoryBackedStore();
        const metrics = createMetrics();
        const logger = createTurnLogger({ directory: dir });
        const deviceCalls = [];

        const embeddingClient = mode.vectorMode
          ? createEmbeddingClient(
            { baseUrl: 'https://embed.invalid', model: 'mock-embed-v1', apiKey: '' },
            { fetch: createMockVectorFetch(), metrics }
          )
          : createEmbeddingClient({}, { metrics });
        const semanticMatcher = createSemanticMatcher({
          embeddingClient,
          config: { minScore: 0.35, topK: 4 },
          metrics
        });
        await semanticMatcher.syncCatalog(catalog);

        const mockFetch = async (_url, init) => {
          const body = JSON.parse(init.body);
          const ctx = JSON.parse(body.messages[1].content);
          if (ctx.step === 1) {
            return Response.json({
              model: 'planner-v1',
              usage: { prompt_tokens: 210, completion_tokens: 40, total_tokens: 250 },
              choices: [{
                message: {
                  content: JSON.stringify({
                    thought: '用户要求先查二号狗实时状态再决定是否下单，先调用 query_device_snapshot。',
                    tool_calls: [{ name: 'query_device_snapshot', args: { device: '二号狗' } }]
                  })
                }
              }]
            });
          }
          const snapObs = ctx.observations.find(obs => obs.tool === 'query_device_snapshot');
          if (snapObs?.data?.state === 'busy') {
            return Response.json({
              model: 'planner-v1',
              usage: { prompt_tokens: 260, completion_tokens: 65, total_tokens: 325 },
              choices: [{
                message: {
                  content: JSON.stringify({
                    thought: '二号狗当前正在执行任务，不满足“不在任务中”的前置条件，不创建草稿并自然说明。',
                    action: 'finalize',
                    answer: '二号狗当前正在执行任务（默认区域1例行巡检，进度 60%，电量 78%），不满足“不在任务中”的条件，因此暂未创建巡检点001-落叶和巡检点002-落叶巡检任务草稿。你可以等待当前任务完成、改为由一号狗执行，或明确说明要排期/取消当前任务。'
                  })
                }
              }]
            });
          }
          return Response.json({
            model: 'planner-v1',
            usage: { prompt_tokens: 260, completion_tokens: 55, total_tokens: 315 },
            choices: [{
              message: {
                content: JSON.stringify({
                  thought: '二号狗当前空闲，满足条件，直接收敛为 submit_task 进入人工确认卡。',
                  intent: 'submit_task',
                  mode: 'new',
                  target_device: { name: '二号狗' },
                  route: { selectors: [{ mode: 'explicit', order: 'as_given', points: ['巡检点001-落叶', '巡检点002-落叶'] }] },
                  detections: ['leaves'],
                  execute_at: 'immediate'
                })
              }
            }]
          });
        };

        const cfg = { model: { baseUrl: 'https://model.invalid', name: 'planner-v1', apiKey: '' }, siteTimeZone: 'Asia/Shanghai' };
        const service = createChatService({
          store,
          device: async (deviceId, action) => {
            deviceCalls.push({ deviceId, action });
            if (deviceId === 'dog-002' && dogState === 'busy') {
              return {
                state: 'busy',
                battery: 78,
                current_task: { device_task_id: 'gw-202', name: '默认区域1例行巡检', priority: 'normal', status: 'running', progress: 60 },
                pending_tasks: []
              };
            }
            return { state: 'idle', battery: 84, current_task: null, pending_tasks: [] };
          },
          catalog,
          runTurn: createAgent(catalog, createInterpreter(catalog, cfg, { fetch: mockFetch, metrics }), undefined, {
            semanticMatcher,
            loopPlanner: createLoopPlanner(cfg, { fetch: mockFetch, metrics }),
            agentConfig: { maxSteps: 4, thinking: 'summary' }
          }),
          mode: 'model',
          modelName: 'planner-v1',
          queryLog: logger,
          metrics
        });

        const chat = await service.create('dog-001');
        const turn = await service.send(chat.id, { text: userText });
        await service.drain();

        // Device read snapshot must have been queried for dog-002, and NEVER dispatched a 'create' write!
        assert.ok(deviceCalls.some(c => c.deviceId === 'dog-002' && c.action === 'device_status'), `${mode.name}/${dogState}: must query dog-002 status`);
        assert.equal(deviceCalls.some(c => c.action === 'create' || c.action === 'cancel'), false, `${mode.name}/${dogState}: must NEVER write to device without user confirmation`);

        const logs = await readTurnLogs(dir);
        assert.equal(logs.length, 1);
        assert.equal(logs[0].loop?.mode, 'unified', `${mode.name}/${dogState}: must run unified loop`);
        assert.equal(logs[0].loop?.steps, 2);
        assert.equal(logs[0].loop?.toolCalls, 1);
        assert.equal(logs[0].semantic?.degraded, !mode.vectorMode);

        if (dogState === 'busy') {
          assert.equal(turn.reply.card, undefined, `${mode.name}/busy: must NOT create confirmation card`);
          assert.equal(turn.session.taskDraft ?? null, null, `${mode.name}/busy: must NOT create taskDraft`);
          assert.match(turn.reply.text, /二号狗.*正在执行任务/);
          assert.match(turn.reply.text, /暂未创建/);
          assert.equal(logs[0].loop?.factFallback, false);
        } else {
          assert.equal(turn.reply.card?.kind, 'submit', `${mode.name}/idle: must generate Harness submit confirmation card`);
          assert.equal(turn.reply.card.deviceId, 'dog-002');
          const locNames = turn.reply.card.details.locations.map(l => l.name);
          assert.deepEqual(locNames, ['巡检点001-落叶', '巡检点002-落叶']);
          assert.ok(turn.reply.thinkingSteps.some(s => s.kind === 'tool' && s.title.includes('query_device_snapshot')));
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }
});

test('multi-step loop streams thinking_step -> thinking_delta -> answer_delta -> done, persists thinkingSteps, and updates /health/metrics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tjgd-p4-slow-'));
  try {
    const store = createMemoryBackedStore();
    const metrics = createMetrics();
    const logger = createTurnLogger({ directory: dir });
    let callNum = 0;

    const mockFetch = async (_url, init) => {
      callNum++;
      const reqBody = JSON.parse(init.body);
      if (callNum === 1) {
        // Planner step 1 (stream: true in full thinking mode): emits reasoning_content + tool_calls JSON
        assert.equal(reqBody.stream, true);
        return makeSseResponse([
          { model: 'reasoner-v1', choices: [{ delta: { reasoning_content: '需要分别查询一号狗的状态与告警。' } }] },
          {
            model: 'reasoner-v1',
            choices: [{
              delta: {
                content: JSON.stringify({
                  thought: '同时查询一号狗实时状态和告警信息',
                  tool_calls: [
                    { name: 'query_device_snapshot', args: { device: '一号狗' } },
                    { name: 'query_device_alarms', args: { device: '一号狗' } }
                  ]
                })
              },
              finish_reason: 'stop'
            }],
            usage: { prompt_tokens: 180, completion_tokens: 45, total_tokens: 225 }
          }
        ]);
      }
      if (callNum === 2) {
        // Planner step 2: converge without more tools and delegate synthesis to streamReply
        return makeSseResponse([
          { model: 'reasoner-v1', choices: [{ delta: { reasoning_content: '两项工具已返回结果，可以综合回复。' } }] },
          {
            model: 'reasoner-v1',
            choices: [{
              delta: { content: JSON.stringify({ thought: '信息齐全，生成最终答复', action: 'finalize', answer: '' }) },
              finish_reason: 'stop'
            }],
            usage: { prompt_tokens: 220, completion_tokens: 25, total_tokens: 245 }
          }
        ]);
      }
      // Step 3: true streaming synthesized answer via createStreamingChat (numbers grounded: 86%, 0 条)
      return makeSseResponse([
        { model: 'reasoner-v1', choices: [{ delta: { content: '一号狗目前空闲，' } }] },
        { model: 'reasoner-v1', choices: [{ delta: { content: '电量 86%，当前告警 0 条。' }, finish_reason: 'stop' }], usage: { prompt_tokens: 140, completion_tokens: 20, total_tokens: 160 } }
      ]);
    };

    const cfg = { model: { baseUrl: 'https://model.invalid', name: 'reasoner-v1', apiKey: '' }, siteTimeZone: 'Asia/Shanghai' };
    const service = createChatService({
      store,
      device: async (_id, action) => {
        if (action === 'device_alarms') return { status: 'ok', alarms: [] };
        return { state: 'idle', battery: 86, current_task: null, pending_tasks: [] };
      },
      catalog,
      runTurn: createAgent(catalog, createInterpreter(catalog, cfg, { fetch: mockFetch, metrics }), undefined, {
        loopPlanner: createLoopPlanner(cfg, { fetch: mockFetch, metrics }),
        streamingChat: createStreamingChat(cfg, { fetch: mockFetch, metrics }),
        agentConfig: { maxSteps: 4, thinking: 'full' }
      }),
      mode: 'model',
      modelName: 'reasoner-v1',
      queryLog: logger,
      metrics
    });

    const server = createHttpServer(service, async () => true, undefined, { metrics });
    const chat = await service.create('dog-001');

    const sseRes = await dispatchHttp(server, 'POST', `/api/chats/${chat.id}`, {
      headers: { Accept: 'text/event-stream' },
      body: { text: '同时查一号狗的状态和告警' }
    });
    await service.drain();

    assert.equal(sseRes.status, 200);
    const frames = parseSseFrames(sseRes.body);
    const eventNames = frames.map(f => f.event);

    const firstThinkingStep = eventNames.indexOf('thinking_step');
    const firstThinkingDelta = eventNames.indexOf('thinking_delta');
    const firstAnswerDelta = eventNames.indexOf('answer_delta');
    const doneIndex = eventNames.indexOf('done');

    assert.ok(firstThinkingStep >= 0, `missing thinking_step in ${eventNames}`);
    assert.ok(firstThinkingDelta >= 0, `missing thinking_delta in ${eventNames}`);
    assert.ok(firstAnswerDelta > firstThinkingStep, 'answer_delta must follow thinking_step');
    assert.ok(doneIndex > firstAnswerDelta, 'done must follow answer_delta');
    assert.equal(eventNames.includes('delta'), false, 'must not emit duplicate fake-stream delta chunks after true answer_delta');

    const streamedText = frames.filter(f => f.event === 'answer_delta').map(f => f.data.text).join('');
    assert.equal(streamedText, '一号狗目前空闲，电量 86%，当前告警 0 条。');

    const donePayload = frames[doneIndex].data;
    assert.equal(donePayload.reply.text, '一号狗目前空闲，电量 86%，当前告警 0 条。');
    assert.ok(donePayload.reply.thinkingSteps.length >= 4, 'done reply should contain persisted thinkingSteps');

    // Reload history and verify thinkingSteps persisted on assistant message body
    const reloaded = await service.read(chat.id, null);
    const assistantMsg = reloaded.messages.find(m => m.role === 'assistant');
    assert.ok(Array.isArray(assistantMsg.body.thinkingSteps) && assistantMsg.body.thinkingSteps.length >= 4);

    // Verify /health/metrics and turns.jsonl loop stats
    const metricsRes = await dispatchHttp(server, 'GET', '/health/metrics');
    assert.equal(metricsRes.status, 200);
    const snap = JSON.parse(metricsRes.body);
    assert.equal(snap.agent.turns, 1);
    assert.ok(snap.agent.totalSteps >= 2);
    assert.equal(snap.agent.toolCalls, 2);
    assert.equal(snap.tokens.totalTokens, 630);

    const logs = await readTurnLogs(dir);
    assert.equal(logs[0].loop?.mode, 'unified');
    assert.equal(logs[0].loop?.toolCalls, 2);
    assert.equal(logs[0].loop?.thinkingMode, 'full');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('hallucinatory device numbers trigger verifyNumericFacts fallback to deterministic template', async () => {
  const store = createMemoryBackedStore();
  let callNum = 0;
  const mockFetch = async () => {
    callNum++;
    if (callNum === 1) {
      return Response.json({
        model: 'hallucinate-model',
        choices: [{
          message: {
            content: JSON.stringify({
              thought: '先查一号狗状态与告警',
              tool_calls: [{ name: 'query_device_snapshot', args: { device: '一号狗' } }]
            })
          }
        }]
      });
    }
    // Fabricate battery 99% when device actually reported 72%!
    return Response.json({
      model: 'hallucinate-model',
      choices: [{
        message: {
          content: JSON.stringify({
            thought: '整理答复',
            action: 'finalize',
            answer: '一号狗电量 99%，一切正常。'
          })
        }
      }]
    });
  };

  const cfg = { model: { baseUrl: 'https://model.invalid', name: 'hallucinate-model', apiKey: '' }, siteTimeZone: 'Asia/Shanghai' };
  const service = createChatService({
    store,
    device: async () => ({ state: 'idle', battery: 72, current_task: null, pending_tasks: [] }),
    catalog,
    runTurn: createAgent(catalog, createInterpreter(catalog, cfg, { fetch: mockFetch }), undefined, {
      loopPlanner: createLoopPlanner(cfg, { fetch: mockFetch }),
      agentConfig: { maxSteps: 4, thinking: 'summary' }
    }),
    mode: 'model',
    modelName: 'hallucinate-model',
    queryLog: () => {}
  });

  const chat = await service.create('dog-001');
  const turn = await service.send(chat.id, { text: '同时查一号狗的状态和告警' });
  await service.drain();

  assert.match(turn.reply.text, /72%/, 'fallback template must preserve real observed battery 72%');
  assert.ok(!turn.reply.text.includes('99%'), 'hallucinated 99% must be blocked by verifyNumericFacts');
  assert.ok(turn.reply.thinkingSteps.some(s => s.title.includes('事实核验回退')));
});

test('POST /api/chats/:id/request/cancel aborts a multi-step unified loop mid-flight', async () => {
  const store = createMemoryBackedStore();
  const metrics = createMetrics();
  let step2Started = false;
  let releaseStep1;
  const step1InFlight = new Promise(resolve => { releaseStep1 = resolve; });

  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const ctx = JSON.parse(body.messages[1].content);
    if (ctx.step === 1) {
      return Response.json({
        model: 'slow-model',
        choices: [{
          message: {
            content: JSON.stringify({
              thought: '调用设备状态查询',
              tool_calls: [{ name: 'query_device_snapshot', args: { device: '一号狗' } }]
            })
          }
        }]
      });
    }
    step2Started = true;
    return Response.json({
      model: 'slow-model',
      choices: [{ message: { content: JSON.stringify({ action: 'finalize', answer: '不应到达第 2 步' }) } }]
    });
  };

  const cfg = { model: { baseUrl: 'https://model.invalid', name: 'slow-model', apiKey: '' }, siteTimeZone: 'Asia/Shanghai' };
  const service = createChatService({
    store,
    device: async () => {
      releaseStep1();
      await new Promise(resolve => setTimeout(resolve, 200));
      return { state: 'idle', battery: 80, current_task: null, pending_tasks: [] };
    },
    catalog,
    runTurn: createAgent(catalog, createInterpreter(catalog, cfg, { fetch: mockFetch, metrics }), undefined, {
      loopPlanner: createLoopPlanner(cfg, { fetch: mockFetch, metrics }),
      agentConfig: { maxSteps: 4, thinking: 'summary' }
    }),
    mode: 'model',
    modelName: 'slow-model',
    queryLog: () => {},
    metrics
  });

  const server = createHttpServer(service, async () => true, undefined, { metrics });
  const chat = await service.create('dog-001');
  const clientRequestId = 'cancel-loop-req-0001';

  const sendPromise = service.send(chat.id, { text: '同时查一号狗的状态和告警', client_request_id: clientRequestId });
  await step1InFlight;

  const cancelRes = await dispatchHttp(server, 'POST', `/api/chats/${chat.id}/request/cancel`, {
    body: { client_request_id: clientRequestId }
  });
  assert.equal(cancelRes.status, 200);
  assert.equal(JSON.parse(cancelRes.body).cancelled, true);

  const turn = await sendPromise;
  await service.drain();

  assert.equal(turn.reply.requestCancelled, true);
  assert.equal(step2Started, false, 'cancelled loop must not start step 2');
  assert.equal(metrics.snapshot().agent.cancelled, 1);
});

test('AGENT_THINKING=off emits zero thinking events and hard-fact template replies stay compatible with legacy SSE', async () => {
  const store = createMemoryBackedStore();
  const mockFetch = async () => Response.json({
    model: 'fast-model',
    choices: [{
      message: {
        content: JSON.stringify({
          thought: '内部思考，off 模式绝不输出',
          intent: 'query',
          queries: [{ subject: 'device', attributes: ['status'] }]
        })
      }
    }]
  });

  const cfg = { model: { baseUrl: 'https://model.invalid', name: 'fast-model', apiKey: '' }, siteTimeZone: 'Asia/Shanghai' };
  const service = createChatService({
    store,
    device: async () => ({ state: 'idle', battery: 91, current_task: null, pending_tasks: [] }),
    catalog,
    runTurn: createAgent(catalog, createInterpreter(catalog, cfg, { fetch: mockFetch }), undefined, {
      loopPlanner: createLoopPlanner(cfg, { fetch: mockFetch }),
      agentConfig: { maxSteps: 4, thinking: 'off' }
    }),
    mode: 'model',
    modelName: 'fast-model',
    queryLog: () => {}
  });

  const server = createHttpServer(service, async () => true);
  const chat = await service.create('dog-001');

  const sseRes = await dispatchHttp(server, 'POST', `/api/chats/${chat.id}`, {
    headers: { Accept: 'text/event-stream' },
    body: { text: '一号狗现在什么状态' }
  });
  await service.drain();

  const frames = parseSseFrames(sseRes.body);
  assert.equal(frames.some(f => f.event === 'thinking_step'), false);
  assert.equal(frames.some(f => f.event === 'thinking_delta'), false);
  assert.equal(frames.some(f => f.event === 'answer_delta'), false);
  assert.ok(frames.some(f => f.event === 'stage'));
  assert.ok(frames.some(f => f.event === 'delta'), 'hard-fact template reply keeps legacy delta framing');
  const done = frames.find(f => f.event === 'done');
  assert.ok(done);
  assert.equal(done.data.reply.thinkingSteps, undefined, 'AGENT_THINKING=off must not persist thinkingSteps');
  assert.match(done.data.reply.text, /空闲/);
});

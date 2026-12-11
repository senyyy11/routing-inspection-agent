import assert from 'node:assert/strict';
import test from 'node:test';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { catalog } from '../backend/catalog.js';
import { createChatService } from '../backend/chat-service.js';
import { openStore } from '../backend/store/store.js';
import { createAgent } from '../agent/pipeline.js';
import { createMemoryRecall, formatTaskEventChunk } from '../agent/memory/recall.js';
import { createConversationSummarizer } from '../agent/memory/summarizer.js';
import { createContextAssembler } from '../agent/memory/context-assembler.js';
import { createTaskMemoryRecord, mergeTaskObservation, mergeTaskReport } from '../agent/memory/task-memory.js';
import { createInterpreter, createSummarizerFn } from '../llm/chat-client.js';
import { createMetrics } from '../harness/metrics.js';
import { createTurnLogger, readTurnLogs } from '../harness/turn-log.js';

function createInMemoryHarnessStore() {
  const chats = new Map();
  const messages = new Map();
  const chatMemory = new Map();
  const taskMemories = new Map();
  const chunks = new Map();
  let nextMsgId = 1;
  let nextChunkId = 1;

  const memoryStore = {
    async getChatMemory(chatId) {
      return chatMemory.get(chatId) ?? { chatId, summary: '', summarizedUpToMsgId: 0, version: 0 };
    },
    async updateChatMemoryOptimistic(chatId, { summary, summarizedUpToMsgId, expectedVersion }) {
      const current = chatMemory.get(chatId) ?? { chatId, summary: '', summarizedUpToMsgId: 0, version: 0 };
      if (current.version !== expectedVersion) return false;
      const watermark = Math.max(Number(current.summarizedUpToMsgId), Number(summarizedUpToMsgId));
      chatMemory.set(chatId, { chatId, summary, summarizedUpToMsgId: watermark, version: current.version + 1 });
      return true;
    },
    async getTaskMemory(taskId) {
      return taskMemories.get(taskId) ?? null;
    },
    async listTaskMemories(chatId, { taskIds, limit = 50 } = {}) {
      const list = [...taskMemories.values()].filter(row => row.chatId === chatId
        && (!taskIds?.length || taskIds.includes(row.taskId)));
      return list.slice(-limit).reverse();
    },
    async upsertTaskMemory(taskId, chatId, memory) {
      const record = { taskId, chatId, memory: structuredClone(memory), updatedAt: new Date().toISOString() };
      taskMemories.set(taskId, record);
      return record;
    },
    async appendMemoryChunk(chatId, { source, sourceMsgId = null, text }) {
      const list = chunks.get(chatId) ?? [];
      const row = { id: nextChunkId++, chatId, source, sourceMsgId, text, createdAt: new Date().toISOString() };
      list.push(row);
      chunks.set(chatId, list);
      return row;
    },
    async listMemoryChunks(chatId, { beforeMsgId = null, limit = 200 } = {}) {
      const list = (chunks.get(chatId) ?? []).filter(row => beforeMsgId == null
        || row.sourceMsgId == null || Number(row.sourceMsgId) < Number(beforeMsgId));
      return list.slice(-limit);
    },
    async listMessagesAfter(chatId, afterMsgId = 0, limit = 500) {
      return (messages.get(chatId) ?? [])
        .filter(msg => Number(msg.id) > Number(afterMsgId))
        .slice(0, limit);
    },
    async getMessageById(chatId, msgId) {
      return (messages.get(chatId) ?? []).find(msg => String(msg.id) === String(msgId)) ?? null;
    }
  };

  const store = {
    memory: memoryStore,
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
    async recall(id, query, beforeId, sourceId) {
      return (messages.get(id) ?? []).filter(m =>
        (sourceId != null && String(m.id) === String(sourceId))
        || (query && m.text.includes(query) && (!beforeId || Number(m.id) < Number(beforeId)))
      ).slice(-4);
    },
    async beginTurn(id, text, turnId, action, uiScopeArea) {
      const userMessageId = String(nextMsgId++);
      messages.get(id).push({ id: userMessageId, role: 'user', text, body: { text, action, ui_scope_area: uiScopeArea }, turnId });
      return { userMessageId };
    },
    async commitReply(session, message, turnId) {
      const existing = chats.get(session.id);
      chats.set(session.id, structuredClone({ ...session, tasks: session.tasks ?? existing?.tasks ?? [] }));
      const assistantMessageId = String(nextMsgId++);
      messages.get(session.id).push({ id: assistantMessageId, role: 'assistant', text: message.text, body: message, turnId });
      return assistantMessageId;
    },
    addTask(chatId, task) {
      const chat = chats.get(chatId);
      chat.tasks = [...(chat.tasks ?? []), structuredClone(task)];
    }
  };

  return { store, memoryStore, chats, messages };
}

test('60-turn conversation resolves turn-2 second point and turn-3 earliest task at turns 59-60 via L2+L3 memory', async () => {
  const { store, memoryStore } = createInMemoryHarnessStore();
  const metrics = createMetrics();
  const memoryRecall = createMemoryRecall({ memoryStore, config: { recallTopK: 4 }, metrics });

  // Deterministic summarizer that merges previous summary with key facts from delta turns.
  let summarizeCalls = 0;
  const summarizer = createConversationSummarizer({
    memoryStore,
    metrics,
    config: { summaryTriggerTurns: 4, summaryBudgetBytes: 2500 },
    summarizeFn: async (prev, delta) => {
      summarizeCalls++;
      const highlights = [];
      for (const msg of delta) {
        if (/巡检点001-窗户|巡检点001-落叶|巡检点001-车位|gw-task-001|gw-task-002|第二个点|确认/u.test(msg.text)) {
          highlights.push(`${msg.role === 'user' ? '用户' : '助手'}:${msg.text.slice(0, 60)}`);
        }
      }
      return [prev, ...highlights].filter(Boolean).join('；') || prev || '已记录常规巡检交流。';
    }
  });

  // Tight L1 budget (1500 bytes) so turns 1-3 definitely fall out of L1 well before turn 60.
  const contextAssembler = createContextAssembler({
    memoryStore,
    memoryRecall,
    config: { recentBudgetBytes: 1500, summaryBudgetBytes: 2500, recallBudgetBytes: 2500, recallTopK: 4 }
  });

  const capturedPayloads = [];
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    capturedPayloads.push(body);
    const userText = body.messages.at(-1).content;
    const ctx = JSON.parse(body.messages[1].content);

    if (userText.includes('确认点位顺序')) {
      return Response.json({
        model: 'mock-llm',
        choices: [{ message: { content: JSON.stringify({ intent: 'chat', reply: '已记录你的点位顺序：第 1 个点巡检点001-窗户，第 2 个点巡检点001-落叶，第 3 个点巡检点001-车位。' }) } }]
      });
    }
    if (userText.includes('再去第二个点查落叶')) {
      // Model uses L2 chatSummary / L3 recalledMemory to resolve "第二个点" -> "巡检点001-落叶"
      const hasSecondPointContext = (ctx.chatSummary ?? '').includes('巡检点001-落叶')
        || (ctx.recalledMemory ?? []).some(chunk => chunk.text.includes('巡检点001-落叶'));
      assert.equal(hasSecondPointContext, true, 'LLM context at turn 59 must carry turn-2 point "巡检点001-落叶" in L2 summary or L3 recall');
      return Response.json({
        model: 'mock-llm',
        choices: [{
          message: {
            content: JSON.stringify({
              intent: 'submit_task',
              mode: 'new',
              route: { selectors: [{ mode: 'explicit', points: ['巡检点001-落叶'] }] },
              detection: 'leaves',
              execute_at: 'immediate'
            })
          }
        }]
      });
    }
    if (userText.includes('查一下最早那单的巡检结果')) {
      const hasEarliestTask = (ctx.taskMemories ?? []).some(m => m.deviceTaskId === 'gw-task-001' || m.taskId === 'local-early-1')
        || (ctx.recalledMemory ?? []).some(chunk => chunk.text.includes('gw-task-001'));
      assert.equal(hasEarliestTask, true, 'LLM context at turn 60 must carry earliest task gw-task-001 in L2 taskMemories or L3 recall');
      return Response.json({
        model: 'mock-llm',
        choices: [{
          message: {
            content: JSON.stringify({
              intent: 'query',
              queries: [{ subject: 'task', ref: { kind: 'named', value: 'gw-task-001' }, attributes: ['result'] }]
            })
          }
        }]
      });
    }
    return Response.json({
      model: 'mock-llm',
      choices: [{ message: { content: JSON.stringify({ intent: 'chat', reply: `收到第 ${capturedPayloads.length} 轮常规对话。` }) } }]
    });
  };

  const service = createChatService({
    store,
    device: async () => ({ state: 'idle', battery: 88, current_task: null, pending_tasks: [] }),
    catalog,
    runTurn: createAgent(catalog, createInterpreter(catalog, {
      MODEL_BASE_URL: 'https://mock-llm.invalid',
      MODEL_NAME: 'mock-llm'
    }, { fetch: mockFetch, metrics })),
    mode: 'model',
    modelName: 'mock-llm',
    queryLog: () => {},
    metrics,
    memoryStore,
    memoryRecall,
    summarizer,
    contextAssembler
  });

  const chat = await service.create('dog-001');

  // Turn 1: greeting
  await service.send(chat.id, { text: '你好，准备安排巡检工作。' });
  await service.drain();

  // Turn 2: confirm 3 ordered points (2nd point = 巡检点001-落叶)
  await service.send(chat.id, { text: '请记住今天确认点位顺序：第一个点巡检点001-窗户，第二个点巡检点001-落叶，第三个点巡检点001-车位。' });
  await service.drain();

  // Turn 3: earliest task created and completed (stored in task list, task_memories, and task_event chunk)
  const earlyTask = {
    id: 'local-early-1',
    chatId: chat.id,
    deviceId: 'dog-001',
    taskId: 'gw-task-001',
    status: 'completed',
    createdAt: '2026-11-28T01:00:00.000Z',
    updatedAt: '2026-11-28T01:05:00.000Z',
    result: ['巡检点001-窗户已关闭', '巡检点001-落叶无明显落叶'],
    summary: { points: [{ name: '巡检点001-窗户', skill: '窗户检测' }, { name: '巡检点001-落叶', skill: '落叶检测' }], priority: '普通' }
  };
  store.addTask(chat.id, earlyTask);
  const earlyMem = mergeTaskObservation(createTaskMemoryRecord(earlyTask), {
    status: 'completed',
    taskId: 'gw-task-001',
    results: earlyTask.result
  });
  await memoryStore.upsertTaskMemory(earlyTask.id, chat.id, earlyMem);
  await memoryStore.appendMemoryChunk(chat.id, {
    source: 'task_event',
    text: formatTaskEventChunk({ taskId: 'gw-task-001', deviceId: 'dog-001', status: 'completed', summary: '最早巡检单 巡检点001-窗户→巡检点001-落叶', results: earlyTask.result })
  });
  await service.send(chat.id, { text: '最早那单任务 gw-task-001 已经跑完巡检点001-窗户和巡检点001-落叶了。' });
  await service.drain();

  // Add a later task in the middle to ensure earliest-vs-latest disambiguation works
  const laterTask = {
    id: 'local-later-2',
    chatId: chat.id,
    deviceId: 'dog-001',
    taskId: 'gw-task-002',
    status: 'completed',
    createdAt: '2026-11-28T02:00:00.000Z',
    updatedAt: '2026-11-28T02:05:00.000Z',
    result: ['巡检点002-窗户正常'],
    summary: { points: [{ name: '巡检点002-窗户', skill: '窗户检测' }], priority: '低' }
  };
  store.addTask(chat.id, laterTask);
  await memoryStore.upsertTaskMemory(laterTask.id, chat.id, createTaskMemoryRecord(laterTask));

  // Turns 4..58: 55 filler turns pushing turns 1-3 well outside L1 window
  for (let turn = 4; turn <= 58; turn++) {
    await service.send(chat.id, { text: `第 ${turn} 轮日常记录：园区道路通行正常，天气晴朗，设备巡航信号稳定无异常情况。` });
    await service.drain();
  }

  // Confirm rolling L2 summarization actually ran and advanced watermark
  assert.ok(summarizeCalls >= 1, `expected background summarizer to run across 58 turns, calls=${summarizeCalls}`);
  const savedMem = await memoryStore.getChatMemory(chat.id);
  assert.ok(savedMem.version >= 1);
  assert.ok(savedMem.summary.includes('巡检点001-落叶'), `L2 summary should preserve turn-2 point 巡检点001-落叶: ${savedMem.summary}`);

  // Turn 59: refer to turn-2's second point ("第二个点") — NOT present in L1!
  const turn59 = await service.send(chat.id, { text: '再去第二个点查落叶' });
  await service.drain();
  const payload59 = capturedPayloads.at(-1);
  const l1History59 = payload59.messages.slice(2, -1);
  assert.equal(l1History59.some(m => m.content.includes('巡检点001-落叶')), false, 'Turn 2 must already be evicted from L1 recent history');
  assert.equal(turn59.reply.card?.kind, 'submit', 'Turn 59 must pass output-validator via L2/L3 mentionSources and propose 巡检点001-落叶');
  assert.deepEqual(turn59.reply.card?.details?.points?.map(p => p.name ?? p), ['巡检点001-落叶']);

  // Turn 60: refer to turn-3's earliest task ("最早那单")
  const turn60 = await service.send(chat.id, { text: '查一下最早那单的巡检结果' });
  await service.drain();
  assert.match(turn60.reply.text, /巡检点001-窗户已关闭/);
  assert.match(turn60.reply.text, /巡检点001-落叶无明显落叶/);
});

test('dual tasks in the same conversation maintain strict per-task memory isolation without cross-talk', async () => {
  const { store, memoryStore } = createInMemoryHarnessStore();
  const taskA = {
    id: 'task-a-id',
    chatId: 'chat-iso',
    deviceId: 'dog-001',
    taskId: 'gw-A',
    status: 'running',
    createdAt: '2026-11-28T03:00:00.000Z',
    updatedAt: '2026-11-28T03:01:00.000Z',
    summary: { points: [{ name: '转角咖啡', skill: '开关窗' }], priority: '普通' }
  };
  const taskB = {
    id: 'task-b-id',
    chatId: 'chat-iso',
    deviceId: 'dog-001',
    taskId: 'gw-B',
    status: 'running',
    createdAt: '2026-11-28T03:10:00.000Z',
    updatedAt: '2026-11-28T03:11:00.000Z',
    summary: { points: [{ name: '仓库', skill: '火情' }], priority: '高' }
  };

  await store.create({ id: 'chat-iso', deviceId: 'dog-001', phase: 'draft', draft: {} });
  store.addTask('chat-iso', taskA);
  store.addTask('chat-iso', taskB);
  await memoryStore.upsertTaskMemory(taskA.id, 'chat-iso', createTaskMemoryRecord(taskA));
  await memoryStore.upsertTaskMemory(taskB.id, 'chat-iso', createTaskMemoryRecord(taskB));

  const device = async (_deviceId, action, data) => {
    if (action === 'alarms' && data.taskId === 'gw-A') return { status: 'running', alarms: ['咖啡店东窗未关'] };
    if (action === 'alarms' && data.taskId === 'gw-B') return { status: 'completed', alarms: [] };
    if (action === 'status' && data.taskId === 'gw-B') return { status: 'completed', results: ['仓库无明火'] };
    if (action === 'images' && data.taskId === 'gw-B') return { status: 'completed', total: 1, images: [{ url: 'https://img.invalid/b1.jpg', label: '仓库抓拍' }] };
    return { state: 'idle', battery: 90, current_task: null, pending_tasks: [] };
  };

  const service = createChatService({
    store,
    device,
    catalog,
    runTurn: createAgent(catalog, async () => ({ input: { intent: 'chat', reply: 'ok' } })),
    mode: 'controls',
    modelName: null,
    queryLog: () => {},
    memoryStore
  });

  // Trigger readTask reports for taskA (alarms) and taskB (status + images) via structured task_result actions
  await service.send('chat-iso', { action: { type: 'task_result', intent: 'alarms', taskId: '00000000-0000-4000-8000-000000000001' } }).catch(() => {});
  // Use UUID-formatted IDs for structured action validation
  const chat = await service.create('dog-001');
  const uuidA = '11111111-1111-4111-8111-111111111111';
  const uuidB = '22222222-2222-4222-8222-222222222222';
  const tA = { ...taskA, id: uuidA, chatId: chat.id };
  const tB = { ...taskB, id: uuidB, chatId: chat.id };
  store.addTask(chat.id, tA);
  store.addTask(chat.id, tB);
  await memoryStore.upsertTaskMemory(uuidA, chat.id, createTaskMemoryRecord(tA));
  await memoryStore.upsertTaskMemory(uuidB, chat.id, createTaskMemoryRecord(tB));

  await service.send(chat.id, { action: { type: 'task_result', intent: 'alarms', taskId: uuidA } });
  await service.send(chat.id, { action: { type: 'task_result', intent: 'status', taskId: uuidB } });
  await service.send(chat.id, { action: { type: 'task_result', intent: 'images', taskId: uuidB, limit: 1 } });
  await service.drain();

  const memA = (await memoryStore.getTaskMemory(uuidA)).memory;
  const memB = (await memoryStore.getTaskMemory(uuidB)).memory;

  assert.deepEqual(memA.alarms, ['咖啡店东窗未关']);
  assert.deepEqual(memA.results, []);
  assert.equal(memA.images.total, 0);
  assert.deepEqual(memA.images.recent, []);
  assert.ok(!JSON.stringify(memA).includes('仓库'), 'Task A memory must not contain Task B data');

  assert.deepEqual(memB.results, ['仓库无明火']);
  assert.equal(memB.images.total, 1);
  assert.equal(memB.images.recent.length, 1);
  assert.equal(memB.images.recent[0].label, '仓库抓拍');
  assert.deepEqual(memB.alarms, []);
  assert.ok(!JSON.stringify(memB).includes('咖啡店东窗未关'), 'Task B memory must not contain Task A alarms');
});

test('summarizer failure and missing model degrade silently without blocking turns while L1+L3 keep working', async () => {
  // 1. Failing summarizer
  const { store, memoryStore } = createInMemoryHarnessStore();
  const metrics = createMetrics();
  const memoryRecall = createMemoryRecall({ memoryStore, config: { recallTopK: 4 }, metrics });
  const failingSummarizer = createConversationSummarizer({
    memoryStore,
    metrics,
    config: { summaryTriggerTurns: 2 },
    summarizeFn: async () => {
      throw new Error('upstream summary outage');
    }
  });
  const contextAssembler = createContextAssembler({
    memoryStore,
    memoryRecall,
    config: { recentBudgetBytes: 400, recallTopK: 4 }
  });

  const service = createChatService({
    store,
    device: async () => ({ state: 'idle', battery: 80, current_task: null, pending_tasks: [] }),
    catalog,
    runTurn: async ({ text, recalledChunks }) => ({
      text: `回复：${text}${recalledChunks?.length ? `（已召回${recalledChunks.length}条）` : ''}`,
      readonly: true
    }),
    mode: 'model',
    modelName: 'mock',
    queryLog: () => {},
    metrics,
    memoryStore,
    memoryRecall,
    summarizer: failingSummarizer,
    contextAssembler
  });

  const chat = await service.create('dog-001');
  await service.send(chat.id, { text: '记得去转角咖啡重点看东侧落地窗有没有关好。' });
  await service.drain();
  for (let i = 0; i < 6; i++) {
    const res = await service.send(chat.id, { text: `无关日常消息编号 ${i}，园区巡检通道当前保持畅通无阻。` });
    assert.ok(res.reply.text.startsWith('回复：'));
    await service.drain();
  }
  assert.ok(metrics.snapshot().memorySummary.failed >= 1, 'failed summary attempts must be counted in metrics');

  // L3 recall still finds turn 1 despite failed L2 summarization
  const recallTurn = await service.send(chat.id, { text: '转角咖啡的落地窗之前提过什么？' });
  await service.drain();
  assert.match(recallTurn.reply.text, /已召回\d+条/);

  // 2. Unconfigured model (createSummarizerFn returns disabled fn, summarizer without summarizeFn skips cleanly)
  const disabledFn = createSummarizerFn({});
  assert.equal(disabledFn.enabled, false);
  assert.equal(await disabledFn('old', [{ role: 'user', text: 'hi' }]), null);

  const skipMetrics = createMetrics();
  const skipSummarizer = createConversationSummarizer({ memoryStore, summarizeFn: undefined, metrics: skipMetrics });
  const skipped = await skipSummarizer.maybeSummarize({ chatId: chat.id, recentMessages: [] });
  assert.equal(skipped.skipped, true);
  assert.equal(skipMetrics.snapshot().memorySummary.skipped, 1);

  // 3. Configured createSummarizerFn calls /chat/completions and returns summary text
  const configuredFn = createSummarizerFn(
    { model: { baseUrl: 'https://summary.invalid', name: 'sum-model', apiKey: 'k' } },
    {
      fetch: async () => Response.json({
        model: 'sum-model',
        usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
        choices: [{ message: { content: '摘要：去转角咖啡查开关窗。' } }]
      }),
      metrics: skipMetrics
    }
  );
  assert.equal(configuredFn.enabled, true);
  const sumText = await configuredFn('', [{ role: 'user', text: '去转角咖啡查开关窗' }]);
  assert.equal(sumText, '摘要：去转角咖啡查开关窗。');
  assert.equal(skipMetrics.snapshot().tokens.totalTokens, 70);
});

test('turns.jsonl records memory layer stats and stays backward-compatible with legacy records', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tjgd-p3-log-'));
  try {
    const logger = createTurnLogger({ directory: dir });
    const { store, memoryStore } = createInMemoryHarnessStore();
    const memoryRecall = createMemoryRecall({ memoryStore });
    const contextAssembler = createContextAssembler({ memoryStore, memoryRecall, config: { recentBudgetBytes: 2000 } });

    const service = createChatService({
      store,
      device: async () => ({ state: 'idle', battery: 90, current_task: null, pending_tasks: [] }),
      catalog,
      runTurn: async () => ({ text: '已收到。', readonly: true }),
      mode: 'model',
      modelName: 'mock',
      queryLog: logger,
      memoryStore,
      memoryRecall,
      contextAssembler
    });

    const chat = await service.create('dog-001');
    await service.send(chat.id, { text: '你好' });
    await service.drain();

    // Append a legacy v0 turn log line without semantic/memory/usage fields
    const legacyLine = JSON.stringify({
      ts: '2026-01-01T00:00:00.000Z',
      conversation_id: 'legacy-chat',
      turn_id: 'legacy-turn',
      device_id: 'dog-001',
      user_text: '旧日志测试',
      model_call: { model_id: null, latency_ms: null, raw_output: null },
      validation: { result: null, errors: [], retry: null },
      routing: { fallback_reason: null },
      draft: {},
      reply_text: '旧回复',
      card_events: [],
      replay: {},
      request: null
    }) + '\n';
    await appendFile(join(dir, 'turns.jsonl'), legacyLine, 'utf8');

    const records = await readTurnLogs(dir);
    assert.equal(records.length, 2);
    const legacy = records.find(r => r.conversation_id === 'legacy-chat');
    const current = records.find(r => r.conversation_id === chat.id);
    assert.equal(legacy.memory, undefined);
    assert.ok(current.memory, 'P3 turn log must include memory stats');
    assert.equal(typeof current.memory.l1Messages, 'number');
    assert.equal(typeof current.memory.l1Bytes, 'number');
    assert.equal(typeof current.memory.l2SummaryBytes, 'number');
    assert.equal(typeof current.memory.l3Chunks, 'number');
    assert.equal(typeof current.memory.totalBytes, 'number');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readTask syncs valid live status to inspection_tasks via observeTask and updates task memory without touching unknown status', async () => {
  const { store, memoryStore } = createInMemoryHarnessStore();
  const observed = [];
  const recorded = [];
  store.observeTask = async (deviceId, taskId, evidence) => {
    observed.push({ deviceId, taskId, evidence });
    return { id: 'local-task-sync', status: evidence.status };
  };
  store.recordTaskReport = async (task, action, report, opts) => {
    recorded.push({ task, action, report, opts });
    const existing = await memoryStore.getTaskMemory(task.id);
    const base = existing?.memory ?? createTaskMemoryRecord(task);
    const next = mergeTaskReport(base, action, report);
    await memoryStore.upsertTaskMemory(task.id, task.chatId, next);
  };

  await store.create({ id: 'chat-sync-1', deviceId: 'dog-001', phase: 'draft', draft: {} });
  store.addTask('chat-sync-1', {
    id: 'local-task-sync',
    chatId: 'chat-sync-1',
    deviceId: 'dog-001',
    taskId: 'gw-sync-1',
    status: 'running',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    summary: { device: '一号狗', points: [{ name: '转角咖啡', skill: '开关窗' }] }
  });

  let mode = 'completed';
  const orchestrator = createChatService({
    store,
    catalog,
    device: async (_deviceId, action) => {
      if (action === 'status') {
        return mode === 'completed'
          ? { status: 'completed', progress: 100, results: ['转角咖啡窗户已关闭'] }
          : { status: 'unknown' };
      }
      return { state: 'idle', battery: 90, current_task: null, pending_tasks: [] };
    },
    runTurn: async ({ session: s, tools }) => {
      const report = await tools.readTask(s.tasks[0], 'status');
      return { text: `状态：${report.status}`, readonly: true };
    },
    memoryStore,
    queryLog: () => {}
  });

  await orchestrator.send('chat-sync-1', { text: '查一下状态' });
  await orchestrator.drain();

  assert.equal(observed.length, 1);
  assert.equal(observed[0].deviceId, 'dog-001');
  assert.equal(observed[0].taskId, 'gw-sync-1');
  assert.equal(observed[0].evidence.status, 'completed');
  assert.deepEqual(observed[0].evidence.results, ['转角咖啡窗户已关闭']);

  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].opts?.skipStatusChunk, true);
  const mem = await memoryStore.getTaskMemory('local-task-sync');
  assert.equal(mem?.memory?.status, 'completed');
  assert.deepEqual(mem?.memory?.results, ['转角咖啡窗户已关闭']);

  // Unknown status must not write back to observeTask
  mode = 'unknown';
  await orchestrator.send('chat-sync-1', { text: '再查一次' });
  await orchestrator.drain();
  assert.equal(observed.length, 1);
});

test('readTask defaults status limit to 1, forwards custom limit N, and archives daily executions via syncDailyExecutions', async () => {
  const { store, memoryStore } = createInMemoryHarnessStore();
  await store.create({ id: 'chat-limit-1', deviceId: 'dog-001', phase: 'draft', draft: {} });
  const taskId = 'agt_00112233445566778899aabbccddeeff';
  const scheduleId = '33333333-3333-4333-8333-333333333333';
  const deviceCalls = [];
  const synced = [];

  const orchestrator = createChatService({
    store,
    catalog,
    memoryStore,
    schedules: {
      enabled: true,
      async syncDailyExecutions(sId, dTaskId, entries) {
        synced.push({ sId, dTaskId, entries });
        return entries.length;
      }
    },
    device: async (_deviceId, action, data) => {
      deviceCalls.push({ action, data });
      if (action === 'status') {
        const all = [
          { executed_at: '2026-12-03T08:00:00+08:00', status: 'completed', results: ['12月3日正常'] },
          { executed_at: '2026-12-02T08:00:00+08:00', status: 'completed', results: ['12月2日正常'] },
          { executed_at: '2026-12-01T08:00:00+08:00', status: 'failed', reason: '电量不足' }
        ];
        return { taskId: data.taskId, status: 'accepted', executions: all.slice(0, data.limit ?? 1) };
      }
      return { state: 'idle' };
    },
    runTurn: async ({ text, tools }) => {
      const requested = text.includes('3次') ? 3 : undefined;
      const report = await tools.readTask({ taskId, deviceId: 'dog-001', scheduleId }, 'status', requested);
      return { text: `返回 ${report.executions.length} 条`, readonly: true };
    },
    queryLog: () => {}
  });

  const first = await orchestrator.send('chat-limit-1', { text: '查每日任务执行情况' });
  await orchestrator.drain();
  assert.equal(first.reply.text, '返回 1 条');
  assert.deepEqual(deviceCalls[0], { action: 'status', data: { taskId, limit: 1 } });

  const second = await orchestrator.send('chat-limit-1', { text: '查最近3次执行情况' });
  await orchestrator.drain();
  assert.equal(second.reply.text, '返回 3 条');
  assert.deepEqual(deviceCalls[1], { action: 'status', data: { taskId, limit: 3 } });

  assert.equal(synced.length, 2);
  assert.equal(synced[0].entries.length, 1);
  assert.equal(synced[1].entries.length, 3);
});

test('PostgreSQL memory tables enforce watermark idempotency, optimistic lock conflict, and task-memory persistence', {
  skip: !process.env.TEST_DATABASE_URL
}, async () => {
  const store = await openStore(process.env.TEST_DATABASE_URL, { demo: true, baseCatalog: catalog });
  const chatId = crypto.randomUUID();
  try {
    await store.create({ id: chatId, deviceId: 'dog-001', phase: 'draft', draft: {} });

    // 1. Optimistic locking & watermark idempotency on inspection_chat_memory
    const initial = await store.memory.getChatMemory(chatId);
    assert.equal(initial.version, 0);
    assert.equal(initial.summarizedUpToMsgId, 0);

    const firstOk = await store.memory.updateChatMemoryOptimistic(chatId, {
      summary: '第1版摘要：转角咖啡',
      summarizedUpToMsgId: 10,
      expectedVersion: 0
    });
    assert.equal(firstOk, true);

    // Stale expectedVersion=0 must conflict and return false
    const conflict = await store.memory.updateChatMemoryOptimistic(chatId, {
      summary: '冲突覆盖',
      summarizedUpToMsgId: 12,
      expectedVersion: 0
    });
    assert.equal(conflict, false);

    // Watermark must never regress even if lower msgId is supplied
    const secondOk = await store.memory.updateChatMemoryOptimistic(chatId, {
      summary: '第2版摘要：转角咖啡与东门',
      summarizedUpToMsgId: 5,
      expectedVersion: 1
    });
    assert.equal(secondOk, true);
    const updated = await store.memory.getChatMemory(chatId);
    assert.equal(updated.version, 2);
    assert.equal(updated.summarizedUpToMsgId, 10);

    // 2. Task dispatch + observation + report write points -> inspection_task_memories & inspection_memory_chunks
    const taskId = await store.checkpointDispatch(
      { id: chatId, deviceId: 'dog-001' },
      { points: [{ pointId: 'p1', lat: 39.101, lng: 117.101, detection: 'window' }], count: 1, priority: 'normal', startAt: new Date().toISOString() },
      { points: [{ name: '转角咖啡', skill: '开关窗' }], priority: '普通' }
    );
    await store.finishDispatch(chatId, taskId, { status: 'running', taskId: 'pg-gw-1' });
    await store.observeTask('dog-001', 'pg-gw-1', { status: 'completed', results: ['转角咖啡窗户已关闭'] });
    await store.recordTaskReport({ id: taskId, chatId, deviceId: 'dog-001', taskId: 'pg-gw-1' }, 'alarms', { status: 'completed', alarms: ['轻微异常'] });

    const taskMem = await store.memory.getTaskMemory(taskId);
    assert.ok(taskMem);
    assert.equal(taskMem.memory.status, 'completed');
    assert.deepEqual(taskMem.memory.results, ['转角咖啡窗户已关闭']);
    assert.deepEqual(taskMem.memory.alarms, ['轻微异常']);

    const chunks = await store.memory.listMemoryChunks(chatId);
    assert.ok(chunks.some(c => c.source === 'task_event' && c.text.includes('pg-gw-1')));
  } finally {
    await store.close();
  }
});

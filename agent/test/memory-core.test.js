import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMemoryStore, migrateMemoryTables } from '../backend/store/memory-store.js';
import {
  createTaskMemoryRecord,
  isTerminalTaskStatus,
  mergeTaskObservation,
  mergeTaskReport,
  selectRelevantTaskMemories
} from '../agent/memory/task-memory.js';
import { SUMMARY_SYSTEM_PROMPT, createConversationSummarizer, truncateUtf8 } from '../agent/memory/summarizer.js';
import { createMemoryRecall, formatTaskEventChunk, formatTurnChunk } from '../agent/memory/recall.js';
import { createContextAssembler } from '../agent/memory/context-assembler.js';
import { createMetrics } from '../harness/metrics.js';

const agentRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function createMockMemoryPool() {
  const chatMemory = new Map();
  const taskMemories = new Map();
  const chunks = [];
  const messages = [];
  let nextChunkId = 1;
  const queries = [];

  const pool = {
    queries,
    messages,
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes('CREATE TABLE IF NOT EXISTS')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM inspection_chat_memory')) {
        const row = chatMemory.get(params[0]);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (sql.includes('INSERT INTO inspection_chat_memory')) {
        const [chatId, summary, watermark] = params;
        if (chatMemory.has(chatId)) return { rows: [], rowCount: 0 };
        const row = {
          chat_id: chatId,
          summary,
          summarized_up_to_msg_id: String(watermark),
          version: 1,
          updated_at: new Date().toISOString()
        };
        chatMemory.set(chatId, row);
        return { rows: [{ version: 1 }], rowCount: 1 };
      }
      if (sql.includes('UPDATE inspection_chat_memory')) {
        const [chatId, summary, watermark, expectedVersion] = params;
        const existing = chatMemory.get(chatId);
        if (!existing || existing.version !== expectedVersion) {
          return { rows: [], rowCount: 0 };
        }
        const nextVersion = existing.version + 1;
        const nextWatermark = Math.max(Number(existing.summarized_up_to_msg_id), Number(watermark));
        const updated = {
          chat_id: chatId,
          summary,
          summarized_up_to_msg_id: String(nextWatermark),
          version: nextVersion,
          updated_at: new Date().toISOString()
        };
        chatMemory.set(chatId, updated);
        return { rows: [{ version: nextVersion }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO inspection_task_memories')) {
        const [taskId, chatId, memory] = params;
        const row = {
          task_id: taskId,
          chat_id: chatId,
          memory: structuredClone(memory),
          updated_at: new Date().toISOString()
        };
        taskMemories.set(taskId, row);
        return { rows: [row], rowCount: 1 };
      }
      if (sql.includes('FROM inspection_task_memories') && sql.includes('WHERE task_id = $1')) {
        const row = taskMemories.get(params[0]);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (sql.includes('FROM inspection_task_memories') && sql.includes('WHERE chat_id = $1')) {
        const chatId = params[0];
        let rows = [...taskMemories.values()].filter(r => r.chat_id === chatId);
        if (sql.includes('ANY($2::text[])')) {
          const idSet = new Set(params[1]);
          rows = rows.filter(r => idSet.has(r.task_id));
          rows = rows.slice(0, params[2]);
        } else {
          rows = rows.slice(0, params[1]);
        }
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('INSERT INTO inspection_memory_chunks')) {
        const [chatId, source, sourceMsgId, text] = params;
        const row = {
          id: String(nextChunkId++),
          chat_id: chatId,
          source,
          source_msg_id: sourceMsgId != null ? String(sourceMsgId) : null,
          text,
          created_at: new Date().toISOString()
        };
        chunks.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (sql.includes('FROM inspection_memory_chunks')) {
        const [chatId, beforeMsgId, limit] = params;
        const filtered = chunks
          .filter(c => c.chat_id === chatId)
          .filter(c => beforeMsgId == null || c.source_msg_id == null || BigInt(c.source_msg_id) < BigInt(beforeMsgId))
          .slice(-limit)
          .reverse();
        return { rows: filtered, rowCount: filtered.length };
      }
      if (sql.includes('FROM inspection_chat_messages') && sql.includes('id > $2')) {
        const [chatId, afterMsgId, limit] = params;
        const filtered = messages
          .filter(m => m.chat_id === chatId && BigInt(m.id) > BigInt(afterMsgId))
          .sort((a, b) => Number(BigInt(a.id) - BigInt(b.id)))
          .slice(0, limit);
        return { rows: filtered, rowCount: filtered.length };
      }
      if (sql.includes('FROM inspection_chat_messages') && sql.includes('id = $2')) {
        const [chatId, msgId] = params;
        const found = messages.find(m => m.chat_id === chatId && String(m.id) === String(msgId));
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      throw new Error(`Unexpected SQL in mock pool: ${sql}`);
    }
  };
  return pool;
}

test('memory-store migrates 3 tables incrementally and enforces optimistic locking & CRUD', async () => {
  const pool = createMockMemoryPool();
  await migrateMemoryTables(pool);

  const ddl = pool.queries[0].sql;
  assert.match(ddl, /CREATE TABLE IF NOT EXISTS inspection_chat_memory/);
  assert.match(ddl, /CREATE TABLE IF NOT EXISTS inspection_task_memories/);
  assert.match(ddl, /CREATE TABLE IF NOT EXISTS inspection_memory_chunks/);
  assert.match(ddl, /CREATE INDEX IF NOT EXISTS inspection_memory_chunks_chat\s+ON inspection_memory_chunks\(chat_id, id\)/);
  assert.doesNotMatch(ddl, /DROP TABLE|ALTER TABLE/i);

  const store = createMemoryStore(pool);

  // Initial empty state
  const empty = await store.getChatMemory('chat-1');
  assert.equal(empty.exists, false);
  assert.equal(empty.version, 0);
  assert.equal(empty.summarizedUpToMsgId, 0);

  // Optimistic insert (version 0 -> 1)
  const ok1 = await store.updateChatMemoryOptimistic('chat-1', {
    summary: '已确认去转角咖啡查开关窗',
    summarizedUpToMsgId: 12,
    expectedVersion: 0
  });
  assert.equal(ok1, true);

  // Concurrent writer with stale expectedVersion=0 fails cleanly
  const conflict0 = await store.updateChatMemoryOptimistic('chat-1', {
    summary: '竞态写入',
    summarizedUpToMsgId: 10,
    expectedVersion: 0
  });
  assert.equal(conflict0, false);

  // Version 1 -> 2 succeeds; stale version 1 fails
  const ok2 = await store.updateChatMemoryOptimistic('chat-1', {
    summary: '已确认转角咖啡与东门，任务 gw-101 已完成',
    summarizedUpToMsgId: 24,
    expectedVersion: 1
  });
  assert.equal(ok2, true);
  assert.equal(
    await store.updateChatMemoryOptimistic('chat-1', { summary: '旧版本', summarizedUpToMsgId: 30, expectedVersion: 1 }),
    false
  );

  const loaded = await store.getChatMemory('chat-1');
  assert.equal(loaded.version, 2);
  assert.equal(loaded.summarizedUpToMsgId, 24);

  // Task memory upsert/get/list
  await store.upsertTaskMemory('t-1', 'chat-1', { taskId: 't-1', status: 'running' });
  await store.upsertTaskMemory('t-2', 'chat-1', { taskId: 't-2', status: 'completed' });
  assert.equal((await store.getTaskMemory('t-1')).memory.status, 'running');
  assert.equal((await store.listTaskMemories('chat-1')).length, 2);
  assert.equal((await store.listTaskMemories('chat-1', { taskIds: ['t-2'] })).length, 1);

  // Chunks append & list with beforeMsgId filter
  await store.appendMemoryChunk('chat-1', { source: 'turn', sourceMsgId: 10, text: '回合1' });
  await store.appendMemoryChunk('chat-1', { source: 'task_event', sourceMsgId: null, text: '任务事件' });
  await store.appendMemoryChunk('chat-1', { source: 'turn', sourceMsgId: 20, text: '回合2' });
  const before15 = await store.listMemoryChunks('chat-1', { beforeMsgId: 15 });
  assert.equal(before15.length, 2);
  assert.deepEqual(before15.map(c => c.text), ['回合1', '任务事件']);

  // Messages after watermark
  pool.messages.push(
    { id: '1', chat_id: 'chat-1', role: 'user', body: { text: 'u1' } },
    { id: '2', chat_id: 'chat-1', role: 'assistant', body: { text: 'a1' } },
    { id: '3', chat_id: 'chat-1', role: 'user', body: { text: 'u2' } }
  );
  const after1 = await store.listMessagesAfter('chat-1', 1);
  assert.deepEqual(after1.map(m => m.id), ['2', '3']);
});

test('task-memory isolates multiple tasks in the same chat and selects active + referenced tasks cleanly', () => {
  assert.equal(isTerminalTaskStatus('completed'), true);
  assert.equal(isTerminalTaskStatus('running'), false);

  const taskA = createTaskMemoryRecord({
    id: 'local-A',
    taskId: 'gw-101',
    deviceId: 'dog-001',
    status: 'queued',
    createdAt: '2026-11-28T08:00:00Z',
    command: {
      points: [{ pointId: 'p1', detection: 'window' }],
      count: 1,
      priority: 'normal'
    },
    summary: { points: ['转角咖啡'], device: '一号狗' }
  });
  const taskB = createTaskMemoryRecord({
    id: 'local-B',
    taskId: 'gw-202',
    deviceId: 'dog-002',
    status: 'running',
    createdAt: '2026-11-28T09:00:00Z',
    command: {
      points: [{ pointId: 'p4', detection: 'fire' }],
      count: 2,
      priority: 'high'
    },
    summary: { points: ['仓库'], device: '二号狗' }
  });

  // Merge observation & reports into A only -> B must remain completely untouched
  let updatedA = mergeTaskObservation(taskA, { status: 'completed', results: ['转角咖啡窗户已关闭'] });
  updatedA = mergeTaskReport(updatedA, 'alarms', { status: 'completed', alarms: [] });
  updatedA = mergeTaskReport(updatedA, 'images', {
    status: 'completed',
    total: 2,
    images: [{ label: '转角咖啡 08:05', url: 'https://oss.example.com/a1.jpg' }]
  });

  assert.equal(updatedA.status, 'completed');
  assert.deepEqual(updatedA.results, ['转角咖啡窗户已关闭']);
  assert.equal(updatedA.alarmsEmpty, true);
  assert.equal(updatedA.images.total, 2);
  // Original taskA was not mutated (immutable) and taskB is completely isolated
  assert.equal(taskA.status, 'queued');
  assert.deepEqual(taskB.results, []);
  assert.equal(taskB.images.total, 0);
  assert.deepEqual(taskB.params.pointNames, ['仓库']);

  // Third completed unrelated task
  const taskC = createTaskMemoryRecord({
    id: 'local-C',
    taskId: 'gw-303',
    deviceId: 'dog-001',
    status: 'completed',
    createdAt: '2026-11-28T08:30:00Z',
    summary: { points: ['北楼'] }
  });

  // Select when user asks about "最早那单" -> must pin running taskB AND select earliest taskA, excluding unrelated taskC
  const selected = selectRelevantTaskMemories([updatedA, taskB, taskC], {
    activeTasks: [taskB],
    text: '最早那单查窗户的结果怎么样？',
    maxCount: 1
  });
  const ids = selected.map(t => t.taskId);
  assert.ok(ids.includes('local-B'), 'running active task must always be pinned');
  assert.ok(ids.includes('local-A'), 'earliest referenced task must be selected');
  assert.equal(ids.includes('local-C'), false, 'unrelated completed task must not leak');
  assert.equal(selected.find(t => t.taskId === 'local-B').pinned, true);
});

test('summarizer advances watermark idempotently, retries optimistic conflict, and degrades gracefully on failure', async () => {
  assert.match(SUMMARY_SYSTEM_PROMPT, /点位/);
  assert.match(SUMMARY_SYSTEM_PROMPT, /任务编号/);
  assert.match(SUMMARY_SYSTEM_PROMPT, /已确认/);

  const pool = createMockMemoryPool();
  const store = createMemoryStore(pool);
  const metrics = createMetrics();

  // Populate 10 complete turns (20 messages)
  for (let t = 1; t <= 10; t++) {
    pool.messages.push(
      { id: String(t * 2 - 1), chat_id: 'chat-sum', role: 'user', body: { text: `第${t}轮用户指令` } },
      { id: String(t * 2), chat_id: 'chat-sum', role: 'assistant', body: { text: `第${t}轮助手回复` } }
    );
  }
  const allMessages = await store.listMessagesAfter('chat-sum', 0);
  // Suppose L1 holds the last 4 turns (msg 13..20), so 6 turns (msg 1..12) are outside L1
  const recentMessages = allMessages.slice(-8);

  // 1. No summarizeFn -> skipped without throwing
  const noModelSummarizer = createConversationSummarizer({ memoryStore: store, metrics, config: { summaryTriggerTurns: 6 } });
  const skipRes = await noModelSummarizer.maybeSummarize({ chatId: 'chat-sum', recentMessages });
  assert.equal(skipRes.updated, false);
  assert.equal(skipRes.skipped, true);

  // 2. Below threshold -> skipped
  const highThreshold = createConversationSummarizer({
    memoryStore: store,
    summarizeFn: async () => 'should not run',
    metrics,
    config: { summaryTriggerTurns: 8 }
  });
  const belowRes = await highThreshold.maybeSummarize({ chatId: 'chat-sum', recentMessages });
  assert.equal(belowRes.updated, false);
  assert.equal(belowRes.reason, 'below_threshold');
  assert.equal(belowRes.pendingTurns, 6);

  // 3. Normal trigger -> advances watermark to msg 12, idempotent on second call
  const calls = [];
  const summarizer = createConversationSummarizer({
    memoryStore: store,
    summarizeFn: async (prev, delta) => {
      calls.push({ prev, count: delta.length });
      return `${prev ? prev + '\n' : ''}摘要覆盖至消息 ${delta.at(-1).id}：确认点位转角咖啡、东门`;
    },
    metrics,
    config: { summaryTriggerTurns: 6, summaryBudgetBytes: 500 }
  });
  const ok = await summarizer.maybeSummarize({ chatId: 'chat-sum', recentMessages });
  assert.equal(ok.updated, true);
  assert.equal(ok.watermark, 12);
  assert.equal(ok.version, 1);
  assert.equal(ok.turnsSummarized, 6);
  assert.equal(calls.length, 1);

  // Idempotent re-run with same window -> below_threshold (0 remaining outside-window turns)
  const repeat = await summarizer.maybeSummarize({ chatId: 'chat-sum', recentMessages });
  assert.equal(repeat.updated, false);
  assert.equal(repeat.reason, 'below_threshold');
  assert.equal(calls.length, 1);

  // 4. Optimistic lock conflict -> retries once with fresh watermark and succeeds
  for (let t = 11; t <= 16; t++) {
    pool.messages.push(
      { id: String(t * 2 - 1), chat_id: 'chat-sum', role: 'user', body: { text: `第${t}轮用户指令` } },
      { id: String(t * 2), chat_id: 'chat-sum', role: 'assistant', body: { text: `第${t}轮助手回复` } }
    );
  }
  const newerRecent = (await store.listMessagesAfter('chat-sum', 0)).slice(-4); // msg 29..32
  let injectedConflict = false;
  const conflictSummarizer = createConversationSummarizer({
    memoryStore: store,
    summarizeFn: async (prev, delta) => {
      if (!injectedConflict) {
        injectedConflict = true;
        // Simulate another worker bumping version 1 -> 2 while summarizeFn was running
        await store.updateChatMemoryOptimistic('chat-sum', {
          summary: '并发写入的旧摘要',
          summarizedUpToMsgId: 14,
          expectedVersion: 1
        });
      }
      return `${prev} + 增量至 ${delta.at(-1).id}`;
    },
    metrics,
    config: { summaryTriggerTurns: 4 }
  });
  const recovered = await conflictSummarizer.maybeSummarize({ chatId: 'chat-sum', recentMessages: newerRecent });
  assert.equal(recovered.updated, true);
  assert.equal(recovered.version, 3);
  assert.equal(recovered.watermark, 28);

  // 5. Failing summarizeFn -> degrades silently and records metrics failure
  const failingSummarizer = createConversationSummarizer({
    memoryStore: store,
    summarizeFn: async () => { throw Object.assign(new Error('upstream down'), { code: 'MODEL_UPSTREAM' }); },
    metrics,
    config: { summaryTriggerTurns: 1 }
  });
  const failRes = await failingSummarizer.maybeSummarize({ chatId: 'chat-sum', recentMessages: [] });
  assert.equal(failRes.updated, false);
  assert.equal(failRes.degraded, true);
  assert.equal(failRes.reason, 'MODEL_UPSTREAM');

  const snap = metrics.snapshot();
  assert.equal(snap.memorySummary.success, 2);
  assert.equal(snap.memorySummary.failed, 1);
  assert.equal(snap.memorySummary.skipped, 1);
});

test('memory recall hits both user and assistant conclusions with synonym paraphrasing and supports sourceId', async () => {
  const pool = createMockMemoryPool();
  const store = createMemoryStore(pool);
  const metrics = createMetrics();

  await store.appendMemoryChunk('chat-r', {
    source: 'turn',
    sourceMsgId: 2,
    text: formatTurnChunk({
      userText: '先去转角咖啡看看窗户关了没，再去东门查落叶',
      assistantText: '已确认路线：第 1 个点转角咖啡（开关窗），第 2 个点东门（落叶）。'
    })
  });
  await store.appendMemoryChunk('chat-r', {
    source: 'task_event',
    sourceMsgId: null,
    text: formatTaskEventChunk({
      taskId: 'gw-101',
      deviceId: 'dog-001',
      status: 'completed',
      results: ['转角咖啡窗户已关严', '东门发现少量落叶']
    })
  });
  await store.appendMemoryChunk('chat-r', {
    source: 'turn',
    sourceMsgId: 10,
    text: formatTurnChunk({
      userText: '顺便看下停车区有没有火情',
      assistantText: '助手结论：停车区当前无火情异常，电量 86%。'
    })
  });
  pool.messages.push({ id: '99', chat_id: 'chat-r', role: 'user', body: { text: '原话来源消息：高优先级执行' } });

  const recall = createMemoryRecall({ memoryStore: store, config: { recallTopK: 4 }, metrics });

  // Paraphrase query hitting assistant conclusion & task event ("喝咖啡那块" -> "转角咖啡")
  const pre = await recall.preRecall({
    chatId: 'chat-r',
    text: '之前喝咖啡那块窗户查出什么结论？',
    excludeMsgIds: [10],
    topK: 3
  });
  assert.equal(pre.degraded, true);
  assert.ok(pre.chunks.length >= 1);
  assert.ok(pre.chunks.some(c => c.text.includes('转角咖啡')));
  assert.equal(pre.chunks.some(c => String(c.sourceMsgId) === '10'), false, 'L1 excluded msg must not be returned');

  // Paraphrase query hitting assistant-only conclusion ("放车的地方" -> "停车区")
  const assistantHit = await recall.searchHistory({
    chatId: 'chat-r',
    query: '放车的地方之前说有没有火情异常？',
    topK: 3
  });
  assert.ok(assistantHit.some(item => item.text.includes('停车区当前无火情异常')));

  // Legacy sourceId exact provenance lookup compatibility
  const bySource = await recall.searchHistory({
    chatId: 'chat-r',
    query: '',
    sourceId: '99'
  });
  assert.equal(bySource.length, 1);
  assert.equal(bySource[0].id, '99');
  assert.match(bySource[0].text, /高优先级执行/);
});

test('context-assembler enforces exact UTF-8 byte budgets and NEVER trims active task memories', async () => {
  const pool = createMockMemoryPool();
  const store = createMemoryStore(pool);

  // Oversized L2 chat summary (> 2500B)
  const hugeSummary = '已确认转角咖啡与东门巡检。'.repeat(120);
  await store.updateChatMemoryOptimistic('chat-ctx', {
    summary: hugeSummary,
    summarizedUpToMsgId: 2,
    expectedVersion: 0
  });

  // Active running task memory (must NEVER be trimmed even under tight budget!)
  const activeTask = createTaskMemoryRecord({
    id: 'active-1',
    taskId: 'gw-active-1',
    deviceId: 'dog-001',
    status: 'running',
    summary: { points: ['转角咖啡', '东门'] }
  });
  await store.upsertTaskMemory('active-1', 'chat-ctx', activeTask);

  // Multiple L3 chunks (> 2500B total)
  for (let i = 1; i <= 5; i++) {
    await store.appendMemoryChunk('chat-ctx', {
      source: 'turn',
      sourceMsgId: i,
      text: `历史记录${i}：转角咖啡开关窗巡检结果详情，${'内容细节'.repeat(80)}`
    });
  }

  // L1 messages (> 2000B total)
  const messages = [];
  for (let i = 1; i <= 15; i++) {
    messages.push(
      { id: String(100 + i * 2 - 1), role: 'user', text: `第${i}轮：看看转角咖啡窗户情况${'补充'.repeat(30)}` },
      { id: String(100 + i * 2), role: 'assistant', text: `第${i}轮回复：好的，正在核对转角咖啡${'说明'.repeat(30)}` }
    );
  }

  const recall = createMemoryRecall({ memoryStore: store, config: { recallTopK: 4 } });
  const assembler = createContextAssembler({
    memoryStore: store,
    memoryRecall: recall,
    config: {
      recentBudgetBytes: 1500,
      summaryBudgetBytes: 600,
      recallBudgetBytes: 700,
      recallTopK: 4
    }
  });

  const assembled = await assembler.assemble({
    chatId: 'chat-ctx',
    text: '转角咖啡窗户巡检历史详情',
    messages,
    session: { tasks: [{ id: 'active-1', taskId: 'gw-active-1', status: 'running' }] }
  });

  assert.ok(assembled.stats.l1Bytes <= 1500, `l1Bytes ${assembled.stats.l1Bytes} exceeded 1500`);
  assert.ok(assembled.stats.l2SummaryBytes <= 600, `l2SummaryBytes ${assembled.stats.l2SummaryBytes} exceeded 600`);
  assert.ok(assembled.stats.l3Bytes <= 700, `l3Bytes ${assembled.stats.l3Bytes} exceeded 700`);
  assert.equal(assembled.stats.l1Messages, assembled.history.length);
  assert.equal(assembled.stats.l2TaskCount, 1);
  assert.equal(assembled.taskMemories[0].taskId, 'active-1');
  assert.equal(assembled.taskMemories[0].pinned, true);
  assert.ok(assembled.stats.totalBytes > 0);

  // Tight overall budget triggers bottom-up trimming (L1 -> L3 -> L2 summary), STILL preserves active taskMemories!
  const tightAssembler = createContextAssembler({
    memoryStore: store,
    memoryRecall: recall,
    config: {
      recentBudgetBytes: 1500,
      summaryBudgetBytes: 600,
      recallBudgetBytes: 700,
      maxTotalMemoryBytes: 500
    }
  });
  const tight = await tightAssembler.assemble({
    chatId: 'chat-ctx',
    text: '转角咖啡窗户巡检历史详情',
    messages,
    session: { tasks: [{ id: 'active-1', taskId: 'gw-active-1', status: 'running' }] }
  });
  assert.ok(tight.stats.l1Bytes + tight.stats.l3Bytes + tight.stats.l2SummaryBytes <= 500);
  assert.equal(tight.taskMemories.length, 1, 'active task memory must NEVER be trimmed');
  assert.equal(tight.taskMemories[0].taskId, 'active-1');
  assert.ok(Buffer.byteLength(truncateUtf8('中文测试截断', 8), 'utf8') <= 8);
});

test('P3 memory modules under agent/agent/memory/ have zero backend or infrastructure imports', () => {
  for (const rel of [
    'agent/memory/task-memory.js',
    'agent/memory/summarizer.js',
    'agent/memory/recall.js',
    'agent/memory/context-assembler.js'
  ]) {
    const content = readFileSync(resolve(agentRoot, rel), 'utf8');
    assert.doesNotMatch(
      content,
      /from\s+['"](?:\.\.\/\.\.\/(?:harness|backend|ui)|pg|pg-boss|mqtt|aedes|node:http|node:https|node:net)/,
      `${rel} must not import upper layers or infrastructure packages`
    );
  }
});

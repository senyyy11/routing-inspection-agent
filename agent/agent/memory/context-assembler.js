import { isTerminalTaskStatus, selectRelevantTaskMemories } from './task-memory.js';
import { truncateUtf8 } from './summarizer.js';
import { selectArchivedDraftsForContext } from './working-state.js';

const DEFAULT_RECENT_BUDGET_BYTES = 8000;
const DEFAULT_SUMMARY_BUDGET_BYTES = 2500;
const DEFAULT_RECALL_BUDGET_BYTES = 2500;
const DEFAULT_RECALL_TOP_K = 4;
const DEFAULT_MAX_TASK_MEMORIES = 4;

function utf8Bytes(value) {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function packRecentPairs(messages = [], budgetBytes) {
  let bytes = 0;
  let cursor = messages.length;
  const pairs = [];
  const includedIds = [];

  while (cursor >= 2) {
    const assistant = messages[--cursor];
    const user = messages[cursor - 1];
    if (assistant?.role !== 'assistant' || user?.role !== 'user') continue;
    cursor--;
    const pair = [
      { role: user.role, text: String(user.text ?? '') },
      { role: assistant.role, text: String(assistant.text ?? '') }
    ];
    const pairBytes = utf8Bytes(pair);
    if (bytes + pairBytes > budgetBytes) break;
    bytes += pairBytes;
    pairs.unshift(...pair);
    if (user.id !== undefined && user.id !== null) includedIds.push(user.id);
    if (assistant.id !== undefined && assistant.id !== null) includedIds.push(assistant.id);
  }

  return { history: pairs, l1Bytes: bytes, includedIds };
}

function packRecalledChunks(chunks = [], budgetBytes) {
  let bytes = 0;
  const packed = [];
  for (const chunk of chunks) {
    if (!chunk?.text) continue;
    const itemBytes = utf8Bytes(chunk.text);
    if (bytes + itemBytes > budgetBytes) {
      if (packed.length === 0 && budgetBytes >= 64) {
        const clipped = truncateUtf8(chunk.text, budgetBytes);
        packed.push({ ...chunk, text: clipped });
        bytes += utf8Bytes(clipped);
      }
      break;
    }
    packed.push(chunk);
    bytes += itemBytes;
  }
  return { recalledChunks: packed, l3Bytes: bytes };
}

export function createContextAssembler({
  memoryStore,
  memoryRecall,
  config = {}
} = {}) {
  const recentBudgetBytes = Number.isSafeInteger(Number(config.recentBudgetBytes)) && Number(config.recentBudgetBytes) > 0
    ? Number(config.recentBudgetBytes)
    : DEFAULT_RECENT_BUDGET_BYTES;
  const summaryBudgetBytes = Number.isSafeInteger(Number(config.summaryBudgetBytes)) && Number(config.summaryBudgetBytes) > 0
    ? Number(config.summaryBudgetBytes)
    : DEFAULT_SUMMARY_BUDGET_BYTES;
  const recallBudgetBytes = Number.isSafeInteger(Number(config.recallBudgetBytes)) && Number(config.recallBudgetBytes) > 0
    ? Number(config.recallBudgetBytes)
    : DEFAULT_RECALL_BUDGET_BYTES;
  const recallTopK = Number.isSafeInteger(Number(config.recallTopK)) && Number(config.recallTopK) > 0
    ? Number(config.recallTopK)
    : DEFAULT_RECALL_TOP_K;
  const maxTaskMemories = Number.isSafeInteger(Number(config.maxTaskMemories)) && Number(config.maxTaskMemories) > 0
    ? Number(config.maxTaskMemories)
    : DEFAULT_MAX_TASK_MEMORIES;
  const maxTotalMemoryBytes = Number.isSafeInteger(Number(config.maxTotalMemoryBytes)) && Number(config.maxTotalMemoryBytes) > 0
    ? Number(config.maxTotalMemoryBytes)
    : null;

  async function assemble({
    chatId,
    text = '',
    messages = [],
    session = {},
    activeTasks,
    beforeMsgId = null,
    skipRecall = false,
    signal
  } = {}) {
    // 1. L1 recent conversation turns within recentBudgetBytes
    let { history, l1Bytes, includedIds } = packRecentPairs(messages, recentBudgetBytes);

    // 2. L2 rolling chat summary + L2 per-task memories (active/unfinished task memories are NEVER trimmed)
    const [chatMemory, rawTaskMemories] = await Promise.all([
      memoryStore?.getChatMemory ? memoryStore.getChatMemory(chatId).catch(() => null) : Promise.resolve(null),
      memoryStore?.listTaskMemories ? memoryStore.listTaskMemories(chatId, { limit: 50 }).catch(() => []) : Promise.resolve([])
    ]);

    let chatSummary = chatMemory?.summary ? truncateUtf8(chatMemory.summary, summaryBudgetBytes) : '';
    let l2SummaryBytes = chatSummary ? utf8Bytes(chatSummary) : 0;

    const inferredActiveTasks = activeTasks
      ?? (Array.isArray(session?.tasks) ? session.tasks.filter(task => !isTerminalTaskStatus(task?.status)) : []);
    const taskMemories = selectRelevantTaskMemories(rawTaskMemories, {
      activeTasks: inferredActiveTasks,
      text,
      maxCount: maxTaskMemories
    });

    // 3. L3 semantic + lexical pre-recall (excluding messages already present in L1)
    let recalledChunks = [];
    let l3Bytes = 0;
    let recallDegraded = false;
    if (!skipRecall && memoryRecall?.preRecall && typeof text === 'string' && text.trim()) {
      const recalled = await memoryRecall.preRecall({
        chatId,
        text,
        excludeMsgIds: includedIds,
        topK: recallTopK,
        beforeMsgId,
        signal
      }).catch(() => ({ degraded: true, chunks: [] }));
      recallDegraded = Boolean(recalled?.degraded);
      const packed = packRecalledChunks(recalled?.chunks ?? [], recallBudgetBytes);
      recalledChunks = packed.recalledChunks;
      l3Bytes = packed.l3Bytes;
    }

    // 4. Optional overall memory budget: trim strictly bottom-up (L1 -> L3 -> L2 summary).
    // Active draft and active/selected taskMemories are NEVER trimmed.
    if (maxTotalMemoryBytes !== null) {
      let trimmableBytes = l1Bytes + l3Bytes + l2SummaryBytes;

      // Trim L1 oldest pairs first
      while (trimmableBytes > maxTotalMemoryBytes && history.length >= 2) {
        const dropped = history.splice(0, 2);
        const droppedBytes = utf8Bytes(dropped);
        l1Bytes = Math.max(0, l1Bytes - droppedBytes);
        trimmableBytes = l1Bytes + l3Bytes + l2SummaryBytes;
      }

      // Trim L3 lowest-priority chunks next
      while (trimmableBytes > maxTotalMemoryBytes && recalledChunks.length > 0) {
        const dropped = recalledChunks.pop();
        const droppedBytes = utf8Bytes(dropped.text);
        l3Bytes = Math.max(0, l3Bytes - droppedBytes);
        trimmableBytes = l1Bytes + l3Bytes + l2SummaryBytes;
      }

      // Trim L2 chat summary last if still over budget
      if (trimmableBytes > maxTotalMemoryBytes && chatSummary) {
        const allowed = Math.max(0, maxTotalMemoryBytes - l1Bytes - l3Bytes);
        chatSummary = truncateUtf8(chatSummary, allowed);
        l2SummaryBytes = chatSummary ? utf8Bytes(chatSummary) : 0;
      }
    }

    const l2TaskBytes = taskMemories.length > 0 ? utf8Bytes(taskMemories.map(t => t.summary || t.taskId)) : 0;
    const archivedDrafts = selectArchivedDraftsForContext(session, { text });

    return {
      history,
      chatSummary,
      taskMemories,
      recalledChunks,
      archivedDrafts,
      stats: {
        l1Messages: history.length,
        l1Bytes,
        l2SummaryBytes,
        l2SummaryWatermark: chatMemory?.summarizedUpToMsgId ?? 0,
        l2SummaryVersion: chatMemory?.version ?? 0,
        l2TaskCount: taskMemories.length,
        l2ArchivedDraftCount: archivedDrafts.length,
        l3Chunks: recalledChunks.length,
        l3Bytes,
        l3Degraded: recallDegraded,
        totalBytes: l1Bytes + l2SummaryBytes + l3Bytes + l2TaskBytes
      }
    };
  }

  return {
    recentBudgetBytes,
    summaryBudgetBytes,
    recallBudgetBytes,
    recallTopK,
    assemble
  };
}

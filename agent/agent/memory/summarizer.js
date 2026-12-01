export const SUMMARY_SYSTEM_PROMPT = [
  '你是巡检对话智能体的长期记忆摘要助手。请将「已有会话摘要」与「新增历史对话」合并为一段紧凑、高保真的中文摘要。',
  '必须完整保留以下事实，绝不可遗漏或篡改：',
  '1. 用户已确认或明确提及的任务参数（时间、执行次数、优先级、检测项）。',
  '2. 明确提及、选择或确认的巡检点位名称、编号、区域与顺序（如第 1 个点、第 2 个点）。',
  '3. 已下发或查询过的任务编号（taskId）、涉及的机器狗设备、任务状态、异常告警与检测结果。',
  '4. 用户明确表达的约束与偏好（如“先别取消”“不要打断”“高优先级”）。',
  '要求：用简洁条目或短句输出，控制在 600 字以内，只记录对话中确实出现过的事实，不编造任何未出现的内容。'
].join('\n');

const DEFAULT_TRIGGER_TURNS = 6;
const DEFAULT_SUMMARY_BUDGET_BYTES = 2500;

export function truncateUtf8(text, maxBytes) {
  const str = String(text ?? '');
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const ellipsis = '…';
  const target = Math.max(0, maxBytes - Buffer.byteLength(ellipsis, 'utf8'));
  let acc = '';
  let bytes = 0;
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > target) break;
    acc += ch;
    bytes += chBytes;
  }
  return acc + ellipsis;
}

function toBigIntId(value) {
  if (value === undefined || value === null || value === '') return null;
  try {
    return BigInt(String(value));
  } catch {
    return null;
  }
}

export function extractCompleteTurns(messages = []) {
  const turns = [];
  for (let i = 0; i < messages.length - 1; i++) {
    const user = messages[i];
    const assistant = messages[i + 1];
    if (user?.role === 'user' && assistant?.role === 'assistant') {
      turns.push({ user, assistant });
      i++;
    }
  }
  return turns;
}

export function createConversationSummarizer({
  memoryStore,
  summarizeFn,
  metrics,
  config = {}
} = {}) {
  const summaryTriggerTurns = Number.isSafeInteger(Number(config.summaryTriggerTurns)) && Number(config.summaryTriggerTurns) >= 1
    ? Number(config.summaryTriggerTurns)
    : DEFAULT_TRIGGER_TURNS;
  const maxSummaryBytes = Number.isSafeInteger(Number(config.summaryBudgetBytes)) && Number(config.summaryBudgetBytes) >= 200
    ? Number(config.summaryBudgetBytes)
    : DEFAULT_SUMMARY_BUDGET_BYTES;

  async function maybeSummarize({
    chatId,
    recentMessages = [],
    allMessagesAfterWatermark,
    signal
  } = {}) {
    if (!chatId) {
      metrics?.recordMemorySummary({ skipped: true });
      return { updated: false, skipped: true, reason: 'missing_chat_id' };
    }
    if (typeof summarizeFn !== 'function') {
      metrics?.recordMemorySummary({ skipped: true });
      return { updated: false, skipped: true, reason: 'no_summarizer' };
    }
    if (!memoryStore) {
      metrics?.recordMemorySummary({ skipped: true });
      return { updated: false, skipped: true, reason: 'no_store' };
    }

    const recentIdSet = new Set(
      (Array.isArray(recentMessages) ? recentMessages : [])
        .map(msg => msg?.id)
        .filter(id => id !== undefined && id !== null)
        .map(String)
    );
    const recentBigIds = [...recentIdSet].map(toBigIntId).filter(id => id !== null);
    const earliestRecentId = recentBigIds.length > 0
      ? recentBigIds.reduce((min, cur) => (cur < min ? cur : min))
      : null;

    for (let attempt = 1; attempt <= 2; attempt++) {
      let current;
      try {
        current = await memoryStore.getChatMemory(chatId);
      } catch (error) {
        metrics?.recordMemorySummary({ ok: false, latencyMs: 0, errorCode: error?.code ?? 'MEMORY_READ_FAILED' });
        return { updated: false, degraded: true, reason: 'store_read_failed' };
      }

      const watermarkBig = toBigIntId(current.summarizedUpToMsgId) ?? 0n;
      let candidates;
      try {
        if (attempt === 1 && Array.isArray(allMessagesAfterWatermark)) {
          candidates = allMessagesAfterWatermark.filter(msg => {
            const bid = toBigIntId(msg?.id);
            return bid !== null && bid > watermarkBig;
          });
        } else if (typeof memoryStore.listMessagesAfter === 'function') {
          candidates = await memoryStore.listMessagesAfter(chatId, current.summarizedUpToMsgId, 500);
        } else {
          candidates = [];
        }
      } catch (error) {
        metrics?.recordMemorySummary({ ok: false, latencyMs: 0, errorCode: error?.code ?? 'MEMORY_LIST_FAILED' });
        return { updated: false, degraded: true, reason: 'store_list_failed' };
      }

      const outsideWindow = candidates.filter(msg => {
        if (msg?.id === undefined || msg?.id === null) return false;
        const idStr = String(msg.id);
        if (recentIdSet.has(idStr)) return false;
        if (earliestRecentId !== null) {
          const bid = toBigIntId(idStr);
          if (bid !== null && bid >= earliestRecentId) return false;
        }
        return true;
      });

      const turns = extractCompleteTurns(outsideWindow);
      if (turns.length < summaryTriggerTurns) {
        return {
          updated: false,
          skipped: true,
          reason: 'below_threshold',
          pendingTurns: turns.length,
          watermark: current.summarizedUpToMsgId,
          version: current.version
        };
      }

      const deltaMessages = turns.flatMap(({ user, assistant }) => [
        { id: user.id, role: 'user', text: String(user.text ?? '') },
        { id: assistant.id, role: 'assistant', text: String(assistant.text ?? '') }
      ]);
      const lastMsg = deltaMessages[deltaMessages.length - 1];
      const nextWatermark = Number.isSafeInteger(Number(lastMsg.id)) ? Number(lastMsg.id) : lastMsg.id;

      const started = Date.now();
      let mergedSummary;
      try {
        if (signal?.aborted) {
          metrics?.recordMemorySummary({ ok: false, latencyMs: 0, errorCode: 'SUMMARY_ABORTED' });
          return { updated: false, degraded: true, reason: 'aborted' };
        }
        const raw = await summarizeFn(current.summary, deltaMessages, {
          signal,
          systemPrompt: SUMMARY_SYSTEM_PROMPT,
          maxBytes: maxSummaryBytes
        });
        if (typeof raw !== 'string' || !raw.trim()) {
          throw Object.assign(new Error('摘要输出为空。'), { code: 'SUMMARY_EMPTY' });
        }
        mergedSummary = truncateUtf8(raw.trim(), maxSummaryBytes);
      } catch (error) {
        const latencyMs = Date.now() - started;
        metrics?.recordMemorySummary({
          ok: false,
          latencyMs,
          errorCode: error?.code ?? error?.name ?? 'SUMMARY_FAILED'
        });
        return { updated: false, degraded: true, reason: error?.code ?? 'summarize_failed' };
      }

      const latencyMs = Date.now() - started;
      let saved = false;
      try {
        saved = await memoryStore.updateChatMemoryOptimistic(chatId, {
          summary: mergedSummary,
          summarizedUpToMsgId: nextWatermark,
          expectedVersion: current.version
        });
      } catch (error) {
        metrics?.recordMemorySummary({
          ok: false,
          latencyMs,
          errorCode: error?.code ?? 'SUMMARY_SAVE_FAILED'
        });
        return { updated: false, degraded: true, reason: 'store_write_failed' };
      }

      if (saved) {
        metrics?.recordMemorySummary({ ok: true, latencyMs });
        return {
          updated: true,
          summary: mergedSummary,
          watermark: nextWatermark,
          version: current.version + 1,
          turnsSummarized: turns.length
        };
      }

      // Optimistic version conflict: retry once with fresh watermark/version
      if (attempt === 2) {
        metrics?.recordMemorySummary({ ok: false, latencyMs, errorCode: 'OPTIMISTIC_CONFLICT' });
        return { updated: false, conflict: true, reason: 'optimistic_conflict' };
      }
    }

    return { updated: false, skipped: true, reason: 'unknown' };
  }

  return {
    summaryTriggerTurns,
    maxSummaryBytes,
    maybeSummarize
  };
}

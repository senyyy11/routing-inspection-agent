import { scoreLexical } from '../semantic/lexical-fallback.js';
import { createSemanticIndex } from '../semantic/vector-store.js';

const DEFAULT_RECALL_TOP_K = 4;
const DEFAULT_RECALL_MIN_SCORE = 0.25;
const DEFAULT_ALPHA = 0.7;

const ORDINAL_EARLY_RE = /最早|第一[单趟次个]|最先|先前|最初/;
const POINT_ORDER_RE = /第[一二三四五六七八九十1-9]个点|第二个点|第一个点/;

export function formatTurnChunk({ userText = '', assistantText = '' } = {}) {
  const parts = [];
  const u = String(userText ?? '').trim();
  const a = String(assistantText ?? '').trim();
  if (u) parts.push(`用户：${u}`);
  if (a) parts.push(`助手：${a}`);
  return parts.join('\n');
}

export function formatTaskEventChunk({ taskId, deviceId, status, summary, results, alarms, reason } = {}) {
  const parts = [];
  if (taskId) parts.push(`任务 ${taskId}`);
  if (deviceId) parts.push(`设备 ${deviceId}`);
  if (status) parts.push(`状态 ${status}`);
  if (summary) parts.push(summary);
  if (Array.isArray(results) && results.length) parts.push(`结果：${results.join('；')}`);
  if (Array.isArray(alarms) && alarms.length) parts.push(`告警：${alarms.join('；')}`);
  if (reason) parts.push(`说明：${reason}`);
  return parts.join(' | ');
}

function buildChunkDocs(chunks = []) {
  return chunks.map(chunk => ({
    id: String(chunk.id),
    text: String(chunk.text ?? ''),
    terms: [String(chunk.text ?? '')],
    metadata: {
      id: chunk.id,
      chatId: chunk.chatId,
      source: chunk.source,
      sourceMsgId: chunk.sourceMsgId ?? null,
      createdAt: chunk.createdAt ?? null
    }
  }));
}

export function createMemoryRecall({
  memoryStore,
  semanticIndex,
  embeddingClient,
  persistence,
  config = {},
  metrics
} = {}) {
  const defaultTopK = Number.isSafeInteger(Number(config.recallTopK)) && Number(config.recallTopK) > 0
    ? Number(config.recallTopK)
    : DEFAULT_RECALL_TOP_K;
  const defaultMinScore = Number.isFinite(Number(config.recallMinScore))
    ? Number(config.recallMinScore)
    : DEFAULT_RECALL_MIN_SCORE;
  const defaultAlpha = Number.isFinite(Number(config.alpha)) ? Number(config.alpha) : DEFAULT_ALPHA;

  const index = semanticIndex ?? (embeddingClient?.enabled
    ? createSemanticIndex({ embeddingClient, persistence, model: embeddingClient.model, alpha: defaultAlpha })
    : null);

  async function rankChunks(chatId, queryText, chunks, { topK = defaultTopK, minScore = defaultMinScore, alpha = defaultAlpha, signal } = {}) {
    if (!chunks.length || typeof queryText !== 'string' || !queryText.trim()) {
      return {
        degraded: !embeddingClient?.enabled,
        degradeReason: embeddingClient?.enabled ? null : 'unconfigured',
        results: []
      };
    }

    const docs = buildChunkDocs(chunks);
    const corpusName = `memory:${chatId}`;

    let degraded = true;
    let degradeReason = 'unconfigured';
    let ranked = [];

    if (index && embeddingClient?.enabled) {
      await index.syncCorpus(corpusName, docs, { signal });
      const searchRes = await index.search(corpusName, queryText, {
        topK: Math.max(topK * 2, 8),
        minScore: 0,
        alpha,
        signal
      });
      degraded = searchRes.degraded;
      degradeReason = searchRes.degradeReason;
      ranked = searchRes.results.map(item => ({
        id: item.metadata.id,
        source: item.metadata.source,
        sourceMsgId: item.metadata.sourceMsgId,
        text: item.text,
        createdAt: item.metadata.createdAt,
        score: item.score,
        cosineScore: item.cosineScore,
        lexicalScore: item.lexicalScore
      }));
    } else {
      const lexicalHits = scoreLexical(queryText, docs);
      ranked = lexicalHits.map(hit => ({
        id: hit.doc.metadata.id,
        source: hit.doc.metadata.source,
        sourceMsgId: hit.doc.metadata.sourceMsgId,
        text: hit.doc.text,
        createdAt: hit.doc.metadata.createdAt,
        score: hit.score,
        cosineScore: null,
        lexicalScore: hit.score
      }));
    }

    // Boost earliest relevant task/point chunk when query explicitly asks for ordinal references
    const asksEarly = ORDINAL_EARLY_RE.test(queryText);
    const asksPointOrder = POINT_ORDER_RE.test(queryText);
    if (asksEarly || asksPointOrder) {
      const idToIndex = new Map(chunks.map((c, idx) => [String(c.id), idx]));
      for (const item of ranked) {
        const idx = idToIndex.get(String(item.id)) ?? chunks.length;
        const earlyRatio = chunks.length > 1 ? 1 - idx / (chunks.length - 1) : 1;
        if (asksEarly && (item.source === 'task_event' || /任务|单|巡检/.test(item.text))) {
          item.score = Number(Math.min(1, item.score + 0.32 * earlyRatio).toFixed(4));
        }
        if (asksPointOrder && /点位|路线|咖啡|东门|广场|仓库|连廊|南门|停车|北楼|→/.test(item.text)) {
          item.score = Number(Math.min(1, item.score + 0.28 * earlyRatio).toFixed(4));
        }
      }
      ranked.sort((a, b) => b.score - a.score || String(a.id).localeCompare(String(b.id)));
    }

    const filtered = ranked.filter(item => item.score >= minScore).slice(0, topK);
    return {
      degraded,
      degradeReason,
      results: filtered
    };
  }

  async function preRecall({
    chatId,
    text,
    excludeMsgIds = [],
    topK = defaultTopK,
    minScore = defaultMinScore,
    beforeMsgId = null,
    signal
  } = {}) {
    if (!memoryStore || !chatId || typeof text !== 'string' || !text.trim()) {
      return {
        degraded: !embeddingClient?.enabled,
        degradeReason: embeddingClient?.enabled ? null : 'unconfigured',
        chunks: []
      };
    }

    const excludeSet = new Set((Array.isArray(excludeMsgIds) ? excludeMsgIds : []).map(String));
    const allChunks = await memoryStore.listMemoryChunks(chatId, { beforeMsgId, limit: 200 });
    const eligible = allChunks.filter(chunk => chunk.sourceMsgId == null || !excludeSet.has(String(chunk.sourceMsgId)));

    const ranked = await rankChunks(chatId, text, eligible, { topK, minScore, signal });

    metrics?.recordSemanticRecall({
      corpus: 'memory',
      hit: ranked.results.length > 0,
      degraded: ranked.degraded
    });

    return {
      degraded: ranked.degraded,
      degradeReason: ranked.degradeReason,
      chunks: ranked.results
    };
  }

  async function searchHistory({
    chatId,
    query = '',
    beforeMsgId = null,
    sourceId = null,
    topK = defaultTopK,
    minScore = defaultMinScore,
    signal
  } = {}) {
    if (!memoryStore || !chatId) return [];

    const results = [];
    const seenKeys = new Set();
    const pushUnique = item => {
      const key = item.sourceMsgId != null ? `msg:${item.sourceMsgId}` : `chunk:${item.id}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      results.push(item);
    };

    const allChunks = await memoryStore.listMemoryChunks(chatId, { beforeMsgId, limit: 200 });

    // Preserve legacy sourceField / sourceId exact lookup compatibility
    if (sourceId !== undefined && sourceId !== null) {
      const sourceStr = String(sourceId);
      const exactChunk = allChunks.find(chunk => chunk.sourceMsgId != null && String(chunk.sourceMsgId) === sourceStr);
      if (exactChunk) {
        pushUnique({
          id: exactChunk.sourceMsgId ?? exactChunk.id,
          chunkId: exactChunk.id,
          source: exactChunk.source,
          sourceMsgId: exactChunk.sourceMsgId,
          text: exactChunk.text,
          score: 1
        });
      } else if (typeof memoryStore.getMessageById === 'function') {
        const msg = await memoryStore.getMessageById(chatId, sourceId);
        if (msg && msg.text) {
          pushUnique({
            id: msg.id,
            source: 'message',
            sourceMsgId: msg.id,
            text: msg.text,
            score: 1
          });
        }
      }
    }

    const cleanedQuery = String(query ?? '').trim();
    if (cleanedQuery && results.length < topK) {
      const ranked = await rankChunks(chatId, cleanedQuery, allChunks, {
        topK,
        minScore,
        signal
      });
      for (const hit of ranked.results) {
        if (results.length >= topK) break;
        pushUnique({
          id: hit.sourceMsgId ?? hit.id,
          chunkId: hit.id,
          source: hit.source,
          sourceMsgId: hit.sourceMsgId,
          text: hit.text,
          score: hit.score
        });
      }
      metrics?.recordSemanticRecall({
        corpus: 'memory',
        hit: ranked.results.length > 0,
        degraded: ranked.degraded
      });
    }

    return results.slice(0, topK);
  }

  return {
    preRecall,
    searchHistory
  };
}

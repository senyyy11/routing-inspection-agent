import assert from 'node:assert/strict';
import test from 'node:test';
import { createMetrics, normalizeUsage } from '../harness/metrics.js';

test('createMetrics produces a JSON-serializable zeroed snapshot initially', () => {
  let now = 1_700_000_000_000;
  const metrics = createMetrics({ clock: () => now });
  now += 500;

  const snap = metrics.snapshot();
  const roundTripped = JSON.parse(JSON.stringify(snap));
  assert.deepEqual(roundTripped, snap);

  assert.equal(snap.uptimeMs, 500);
  assert.equal(snap.model.calls, 0);
  assert.equal(snap.model.latency.avgMs, 0);
  assert.equal(snap.embedding.calls, 0);
  assert.deepEqual(snap.tokens, {
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0
  });
  assert.equal(snap.semantic.hitRate, 0);
  assert.equal(snap.semantic.degradeRate, 0);
  assert.equal(snap.agent.turns, 0);
  assert.equal(snap.agent.avgSteps, 0);
  assert.equal(snap.fallbacks.rate, 0);
  assert.equal(snap.retries.rate, 0);
  assert.equal(snap.memorySummary.successRate, 0);
  assert.deepEqual(snap.voice, {
    asr: {
      calls: 0,
      success: 0,
      errors: 0,
      errorCodes: {},
      byProvider: {},
      latency: { count: 0, totalMs: 0, avgMs: 0, minMs: 0, maxMs: 0, p95Ms: 0 }
    },
    tts: {
      calls: 0,
      success: 0,
      errors: 0,
      chars: 0,
      errorCodes: {},
      byProvider: {},
      latency: { count: 0, totalMs: 0, avgMs: 0, minMs: 0, maxMs: 0, p95Ms: 0 }
    }
  });
});

test('normalizeUsage handles OpenAI snake_case and camelCase token payloads', () => {
  assert.deepEqual(
    normalizeUsage({
      prompt_tokens: 120,
      completion_tokens: 45,
      total_tokens: 165,
      completion_tokens_details: { reasoning_tokens: 18 }
    }),
    { promptTokens: 120, completionTokens: 45, totalTokens: 165, reasoningTokens: 18 }
  );
  assert.deepEqual(
    normalizeUsage({ promptTokens: 30, completionTokens: 10, reasoningTokens: 4 }),
    { promptTokens: 30, completionTokens: 10, totalTokens: 40, reasoningTokens: 4 }
  );
  assert.deepEqual(normalizeUsage(null), {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    reasoningTokens: 0
  });
});

test('createMetrics aggregates model, embedding, semantic recall, agent loop, retries, fallbacks, and memory summaries', () => {
  let now = 1_700_000_000_000;
  const metrics = createMetrics({ clock: () => now });

  // Model calls
  metrics.recordModelCall({
    latencyMs: 320,
    ok: true,
    usage: { prompt_tokens: 500, completion_tokens: 100, total_tokens: 600, completion_tokens_details: { reasoning_tokens: 25 } }
  });
  metrics.recordModelCall({
    latencyMs: 880,
    ok: false,
    retried: true,
    errorCode: 'MODEL_TIMEOUT'
  });
  metrics.recordModelCall({
    latencyMs: 400,
    ok: true,
    usage: { promptTokens: 400, completionTokens: 80, totalTokens: 480 }
  });

  // Embedding calls
  metrics.recordEmbeddingCall({
    latencyMs: 45,
    ok: true,
    inputs: 3,
    usage: { prompt_tokens: 90, total_tokens: 90 }
  });
  metrics.recordEmbeddingCall({
    latencyMs: 3000,
    ok: false,
    inputs: 1,
    degraded: true,
    errorCode: 'EMBEDDING_TIMEOUT'
  });

  // Semantic recall
  metrics.recordSemanticRecall({ corpus: 'intent', hit: true, degraded: false });
  metrics.recordSemanticRecall({ corpus: 'intent', hit: false, degraded: true });
  metrics.recordSemanticRecall({ corpus: 'point', hit: true, degraded: true });
  metrics.recordSemanticRecall({ corpus: 'memory', hit: true, degraded: false });

  // Agent turns
  metrics.recordAgentTurn({ steps: 1, path: 'fast', ok: true, latencyMs: 350 });
  metrics.recordAgentTurn({
    steps: 3,
    path: 'slow',
    ok: true,
    retried: true,
    tools: ['query_device_snapshot', 'recall_history'],
    latencyMs: 1200
  });
  metrics.recordAgentTurn({
    steps: 2,
    path: 'slow',
    ok: true,
    fallback: true,
    fallbackReason: 'schema_invalid_after_retry',
    tools: ['query_device_snapshot'],
    latencyMs: 900
  });
  metrics.recordAgentTurn({
    steps: 1,
    path: 'fast',
    cancelled: true,
    latencyMs: 150
  });

  // Async memory summary
  metrics.recordMemorySummary({ ok: true, latencyMs: 420 });
  metrics.recordMemorySummary({ ok: false, latencyMs: 800, errorCode: 'MODEL_UPSTREAM' });
  metrics.recordMemorySummary({ skipped: true });

  now += 2000;
  const snap = metrics.snapshot();

  assert.equal(snap.model.calls, 3);
  assert.equal(snap.model.success, 2);
  assert.equal(snap.model.errors, 1);
  assert.equal(snap.model.retries, 1);
  assert.deepEqual(snap.model.errorCodes, { MODEL_TIMEOUT: 1 });
  assert.equal(snap.model.latency.minMs, 320);
  assert.equal(snap.model.latency.maxMs, 880);
  assert.equal(snap.model.latency.avgMs, 533.33);
  assert.deepEqual(snap.model.usage, {
    promptTokens: 900,
    completionTokens: 180,
    totalTokens: 1080,
    reasoningTokens: 25
  });

  assert.equal(snap.embedding.calls, 2);
  assert.equal(snap.embedding.success, 1);
  assert.equal(snap.embedding.errors, 1);
  assert.equal(snap.embedding.degraded, 1);
  assert.equal(snap.embedding.inputs, 4);
  assert.deepEqual(snap.embedding.errorCodes, { EMBEDDING_TIMEOUT: 1 });
  assert.deepEqual(snap.embedding.usage, { promptTokens: 90, totalTokens: 90 });

  assert.deepEqual(snap.tokens, {
    promptTokens: 990,
    completionTokens: 180,
    reasoningTokens: 25,
    totalTokens: 1170
  });

  assert.equal(snap.semantic.total, 4);
  assert.equal(snap.semantic.hits, 3);
  assert.equal(snap.semantic.misses, 1);
  assert.equal(snap.semantic.degraded, 2);
  assert.equal(snap.semantic.hitRate, 0.75);
  assert.equal(snap.semantic.degradeRate, 0.5);
  assert.deepEqual(snap.semantic.byCorpus.intent, {
    total: 2,
    hits: 1,
    misses: 1,
    degraded: 1,
    hitRate: 0.5,
    degradeRate: 0.5
  });

  assert.equal(snap.agent.turns, 4);
  assert.equal(snap.agent.completed, 3);
  assert.equal(snap.agent.cancelled, 1);
  assert.equal(snap.agent.fastPath, 2);
  assert.equal(snap.agent.slowPath, 2);
  assert.equal(snap.agent.maxSteps, 3);
  assert.equal(snap.agent.avgSteps, 1.75);
  assert.deepEqual(snap.agent.stepsDistribution, { '1': 2, '2': 1, '3': 1 });
  assert.equal(snap.agent.toolCalls, 3);
  assert.deepEqual(snap.agent.toolsByName, {
    query_device_snapshot: 2,
    recall_history: 1
  });

  assert.equal(snap.fallbacks.total, 1);
  assert.equal(snap.fallbacks.rate, 0.25);
  assert.deepEqual(snap.fallbacks.byReason, { schema_invalid_after_retry: 1 });

  assert.equal(snap.retries.total, 1);
  assert.equal(snap.retries.turnsRetried, 1);
  assert.equal(snap.retries.rate, 0.25);

  assert.equal(snap.memorySummary.attempts, 2);
  assert.equal(snap.memorySummary.success, 1);
  assert.equal(snap.memorySummary.failed, 1);
  assert.equal(snap.memorySummary.skipped, 1);
  assert.equal(snap.memorySummary.successRate, 0.5);
  assert.deepEqual(snap.memorySummary.errorCodes, { MODEL_UPSTREAM: 1 });
});

test('snapshot isolation and reset clear all counters cleanly', () => {
  const metrics = createMetrics();
  metrics.recordFallback('manual_test');
  metrics.recordRetry('embedding');

  const first = metrics.snapshot();
  first.fallbacks.total = 999;
  first.fallbacks.byReason.manual_test = 999;

  const second = metrics.snapshot();
  assert.equal(second.fallbacks.total, 1);
  assert.equal(second.fallbacks.byReason.manual_test, 1);
  assert.equal(second.retries.byKind.embedding, 1);

  metrics.reset();
  const cleared = metrics.snapshot();
  assert.equal(cleared.fallbacks.total, 0);
  assert.deepEqual(cleared.fallbacks.byReason, {});
  assert.equal(cleared.retries.total, 0);
});

test('createMetrics aggregates voice ASR and TTS calls, providers, errorCodes, chars, and latencies', () => {
  const metrics = createMetrics();

  metrics.recordVoiceAsr({ latencyMs: 180, ok: true, provider: 'volcengine' });
  metrics.recordVoiceAsr({ latencyMs: 420, ok: false, provider: 'volcengine', errorCode: 'VOICE_TIMEOUT' });
  metrics.recordVoiceAsr({ latencyMs: 90, ok: true, provider: 'openai-compat' });
  metrics.recordVoiceAsr({ latencyMs: 150, ok: false, provider: 'mock' });
  metrics.recordVoiceAsr({});

  metrics.recordVoiceTts({ latencyMs: 120, ok: true, provider: 'volcengine', chars: 25 });
  metrics.recordVoiceTts({ latencyMs: 360, ok: false, provider: 'openai-compat', chars: 10, errorCode: 'VOICE_UPSTREAM_AUTH' });
  metrics.recordVoiceTts({ latencyMs: 60, ok: true, provider: 'mock', chars: 15.8 });

  const snap = metrics.snapshot();
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap);

  assert.equal(snap.voice.asr.calls, 5);
  assert.equal(snap.voice.asr.success, 3);
  assert.equal(snap.voice.asr.errors, 2);
  assert.deepEqual(snap.voice.asr.errorCodes, { VOICE_TIMEOUT: 1 });
  assert.deepEqual(snap.voice.asr.byProvider, {
    mock: 1,
    'openai-compat': 1,
    unknown: 1,
    volcengine: 2
  });
  assert.equal(snap.voice.asr.latency.count, 4);
  assert.equal(snap.voice.asr.latency.minMs, 90);
  assert.equal(snap.voice.asr.latency.maxMs, 420);
  assert.equal(snap.voice.asr.latency.totalMs, 840);
  assert.equal(snap.voice.asr.latency.avgMs, 210);

  assert.equal(snap.voice.tts.calls, 3);
  assert.equal(snap.voice.tts.success, 2);
  assert.equal(snap.voice.tts.errors, 1);
  assert.equal(snap.voice.tts.chars, 50);
  assert.deepEqual(snap.voice.tts.errorCodes, { VOICE_UPSTREAM_AUTH: 1 });
  assert.deepEqual(snap.voice.tts.byProvider, {
    mock: 1,
    'openai-compat': 1,
    volcengine: 1
  });
  assert.equal(snap.voice.tts.latency.count, 3);
  assert.equal(snap.voice.tts.latency.minMs, 60);
  assert.equal(snap.voice.tts.latency.maxMs, 360);
  assert.equal(snap.voice.tts.latency.totalMs, 540);
  assert.equal(snap.voice.tts.latency.avgMs, 180);
});

test('voice metrics sanitize negative/non-finite inputs and isolate/reset cleanly', () => {
  const metrics = createMetrics();

  metrics.recordVoiceAsr({ latencyMs: -10, ok: true, provider: '   ', errorCode: 'SHOULD_IGNORE' });
  metrics.recordVoiceAsr({ latencyMs: 50, ok: false, provider: 'mock', errorCode: '   ' });
  metrics.recordVoiceTts({ latencyMs: Number.NaN, ok: false, provider: 'mock', chars: -50 });
  metrics.recordVoiceTts({ latencyMs: Number.POSITIVE_INFINITY, ok: true, provider: 'mock', chars: Number.POSITIVE_INFINITY });

  const snap = metrics.snapshot();
  assert.equal(snap.voice.asr.latency.count, 2);
  assert.equal(snap.voice.asr.latency.minMs, 0);
  assert.equal(snap.voice.asr.latency.maxMs, 50);
  assert.deepEqual(snap.voice.asr.byProvider, { mock: 1, unknown: 1 });
  assert.deepEqual(snap.voice.asr.errorCodes, {});

  assert.equal(snap.voice.tts.chars, 0);
  assert.equal(snap.voice.tts.latency.count, 2);
  assert.equal(snap.voice.tts.latency.totalMs, 0);
  assert.equal(snap.voice.tts.latency.maxMs, 0);

  snap.voice.asr.calls = 999;
  snap.voice.asr.byProvider.unknown = 999;
  snap.voice.tts.errorCodes.FAKE = 1;
  snap.voice.tts.latency.count = 999;

  const isolated = metrics.snapshot();
  assert.equal(isolated.voice.asr.calls, 2);
  assert.equal(isolated.voice.asr.byProvider.unknown, 1);
  assert.deepEqual(isolated.voice.tts.errorCodes, {});
  assert.equal(isolated.voice.tts.latency.count, 2);

  metrics.reset();
  const cleared = metrics.snapshot();
  assert.deepEqual(cleared.voice, {
    asr: {
      calls: 0,
      success: 0,
      errors: 0,
      errorCodes: {},
      byProvider: {},
      latency: { count: 0, totalMs: 0, avgMs: 0, minMs: 0, maxMs: 0, p95Ms: 0 }
    },
    tts: {
      calls: 0,
      success: 0,
      errors: 0,
      chars: 0,
      errorCodes: {},
      byProvider: {},
      latency: { count: 0, totalMs: 0, avgMs: 0, minMs: 0, maxMs: 0, p95Ms: 0 }
    }
  });
});

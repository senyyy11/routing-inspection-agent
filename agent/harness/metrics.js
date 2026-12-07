function nonNegativeNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function nonNegativeInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : 0;
}

function ratio(numerator, denominator) {
  if (!denominator) return 0;
  return Number((numerator / denominator).toFixed(4));
}

export function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') {
    return { promptTokens: 0, completionTokens: 0, totalTokens: 0, reasoningTokens: 0 };
  }
  const promptTokens = nonNegativeInt(usage.promptTokens ?? usage.prompt_tokens ?? usage.input_tokens);
  const completionTokens = nonNegativeInt(usage.completionTokens ?? usage.completion_tokens ?? usage.output_tokens);
  const reasoningTokens = nonNegativeInt(
    usage.reasoningTokens ?? usage.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens
  );
  const rawTotal = usage.totalTokens ?? usage.total_tokens;
  const totalTokens = rawTotal != null ? nonNegativeInt(rawTotal) : promptTokens + completionTokens;
  return { promptTokens, completionTokens, totalTokens, reasoningTokens };
}

function createLatencyTracker(maxSamples) {
  let count = 0;
  let totalMs = 0;
  let minMs = null;
  let maxMs = 0;
  const samples = [];
  let cursor = 0;

  return {
    record(latencyMs) {
      if (latencyMs === undefined || latencyMs === null) return;
      const value = nonNegativeNumber(latencyMs);
      count++;
      totalMs += value;
      if (minMs === null || value < minMs) minMs = value;
      if (value > maxMs) maxMs = value;
      if (maxSamples > 0) {
        if (samples.length < maxSamples) samples.push(value);
        else {
          samples[cursor] = value;
          cursor = (cursor + 1) % maxSamples;
        }
      }
    },
    snapshot() {
      let p95Ms = 0;
      if (samples.length) {
        const sorted = samples.slice().sort((a, b) => a - b);
        const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
        p95Ms = Number(sorted[index].toFixed(2));
      }
      return {
        count,
        totalMs: Number(totalMs.toFixed(2)),
        avgMs: count ? Number((totalMs / count).toFixed(2)) : 0,
        minMs: minMs === null ? 0 : Number(minMs.toFixed(2)),
        maxMs: Number(maxMs.toFixed(2)),
        p95Ms
      };
    },
    reset() {
      count = 0;
      totalMs = 0;
      minMs = null;
      maxMs = 0;
      samples.length = 0;
      cursor = 0;
    }
  };
}

function incrementMap(map, key, by = 1) {
  const normalized = typeof key === 'string' && key.trim() ? key.trim() : 'unknown';
  map.set(normalized, (map.get(normalized) ?? 0) + by);
}

function mapToObject(map) {
  return Object.fromEntries([...map.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

export function createMetrics({ clock = Date.now, maxLatencySamples = 200 } = {}) {
  let startedAt = clock();

  const modelLatency = createLatencyTracker(maxLatencySamples);
  const embeddingLatency = createLatencyTracker(maxLatencySamples);
  const turnLatency = createLatencyTracker(maxLatencySamples);
  const summaryLatency = createLatencyTracker(maxLatencySamples);
  const voiceAsrLatency = createLatencyTracker(maxLatencySamples);
  const voiceTtsLatency = createLatencyTracker(maxLatencySamples);

  const state = {};

  function initState() {
    startedAt = clock();
    modelLatency.reset();
    embeddingLatency.reset();
    turnLatency.reset();
    summaryLatency.reset();
    voiceAsrLatency.reset();
    voiceTtsLatency.reset();
    state.model = {
      calls: 0,
      success: 0,
      errors: 0,
      retries: 0,
      errorCodes: new Map(),
      tokens: { promptTokens: 0, completionTokens: 0, totalTokens: 0, reasoningTokens: 0 }
    };
    state.embedding = {
      calls: 0,
      success: 0,
      errors: 0,
      degraded: 0,
      inputs: 0,
      errorCodes: new Map(),
      tokens: { promptTokens: 0, totalTokens: 0 }
    };
    state.semantic = {
      total: 0,
      hits: 0,
      misses: 0,
      degraded: 0,
      byCorpus: new Map()
    };
    state.agent = {
      turns: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      fastPath: 0,
      slowPath: 0,
      totalSteps: 0,
      maxSteps: 0,
      stepsDistribution: new Map(),
      toolCalls: 0,
      toolsByName: new Map()
    };
    state.fallbacks = {
      total: 0,
      byReason: new Map()
    };
    state.retries = {
      total: 0,
      turnsRetried: 0,
      byKind: new Map()
    };
    state.memorySummary = {
      attempts: 0,
      success: 0,
      failed: 0,
      skipped: 0,
      errorCodes: new Map()
    };
    state.voice = {
      asr: {
        calls: 0,
        success: 0,
        errors: 0,
        errorCodes: new Map(),
        byProvider: new Map()
      },
      tts: {
        calls: 0,
        success: 0,
        errors: 0,
        chars: 0,
        errorCodes: new Map(),
        byProvider: new Map()
      }
    };
  }

  initState();

  function ensureCorpus(corpus) {
    const key = typeof corpus === 'string' && corpus.trim() ? corpus.trim() : 'default';
    let entry = state.semantic.byCorpus.get(key);
    if (!entry) {
      entry = { total: 0, hits: 0, misses: 0, degraded: 0 };
      state.semantic.byCorpus.set(key, entry);
    }
    return entry;
  }

  return {
    recordModelCall({ latencyMs, ok = true, usage, retried = false, errorCode } = {}) {
      state.model.calls++;
      if (ok) state.model.success++;
      else {
        state.model.errors++;
        if (errorCode) incrementMap(state.model.errorCodes, errorCode);
      }
      if (retried) {
        state.model.retries++;
        state.retries.total++;
        incrementMap(state.retries.byKind, 'model');
      }
      modelLatency.record(latencyMs);
      if (usage) {
        const normalized = normalizeUsage(usage);
        state.model.tokens.promptTokens += normalized.promptTokens;
        state.model.tokens.completionTokens += normalized.completionTokens;
        state.model.tokens.totalTokens += normalized.totalTokens;
        state.model.tokens.reasoningTokens += normalized.reasoningTokens;
      }
    },

    recordEmbeddingCall({ latencyMs, ok = true, inputs = 0, usage, degraded = false, errorCode } = {}) {
      state.embedding.calls++;
      if (ok) state.embedding.success++;
      else {
        state.embedding.errors++;
        if (errorCode) incrementMap(state.embedding.errorCodes, errorCode);
      }
      if (degraded) state.embedding.degraded++;
      state.embedding.inputs += nonNegativeInt(inputs);
      embeddingLatency.record(latencyMs);
      if (usage) {
        const normalized = normalizeUsage(usage);
        state.embedding.tokens.promptTokens += normalized.promptTokens;
        state.embedding.tokens.totalTokens += normalized.totalTokens;
      }
    },

    recordSemanticRecall({ corpus = 'default', hit = false, degraded = false } = {}) {
      state.semantic.total++;
      if (hit) state.semantic.hits++;
      else state.semantic.misses++;
      if (degraded) state.semantic.degraded++;
      const entry = ensureCorpus(corpus);
      entry.total++;
      if (hit) entry.hits++;
      else entry.misses++;
      if (degraded) entry.degraded++;
    },

    recordFallback(reason = 'unknown') {
      const code = typeof reason === 'object' && reason !== null ? (reason.reason ?? reason.code ?? 'unknown') : reason;
      state.fallbacks.total++;
      incrementMap(state.fallbacks.byReason, code);
    },

    recordRetry(kind = 'model') {
      const label = typeof kind === 'object' && kind !== null ? (kind.kind ?? 'model') : kind;
      state.retries.total++;
      incrementMap(state.retries.byKind, label);
    },

    recordAgentTurn({
      steps = 1,
      path = 'fast',
      fallback = false,
      fallbackReason,
      retried = false,
      toolCalls = 0,
      tools,
      cancelled = false,
      ok = true,
      latencyMs
    } = {}) {
      const stepCount = nonNegativeInt(steps);
      state.agent.turns++;
      if (cancelled) state.agent.cancelled++;
      else if (ok) state.agent.completed++;
      else state.agent.failed++;

      if (path === 'slow') state.agent.slowPath++;
      else state.agent.fastPath++;

      state.agent.totalSteps += stepCount;
      if (stepCount > state.agent.maxSteps) state.agent.maxSteps = stepCount;
      const bucket = String(stepCount);
      state.agent.stepsDistribution.set(bucket, (state.agent.stepsDistribution.get(bucket) ?? 0) + 1);

      if (Array.isArray(tools)) {
        state.agent.toolCalls += tools.length;
        for (const name of tools) incrementMap(state.agent.toolsByName, name);
      } else {
        state.agent.toolCalls += nonNegativeInt(toolCalls);
      }

      if (fallback || fallbackReason) {
        state.fallbacks.total++;
        incrementMap(state.fallbacks.byReason, fallbackReason ?? 'unknown');
      }
      if (retried) {
        state.retries.turnsRetried++;
      }
      turnLatency.record(latencyMs);
    },

    recordMemorySummary({ ok = true, skipped = false, latencyMs, errorCode } = {}) {
      if (skipped) {
        state.memorySummary.skipped++;
        return;
      }
      state.memorySummary.attempts++;
      if (ok) state.memorySummary.success++;
      else {
        state.memorySummary.failed++;
        if (errorCode) incrementMap(state.memorySummary.errorCodes, errorCode);
      }
      summaryLatency.record(latencyMs);
    },

    recordVoiceAsr({ latencyMs, ok = true, provider, errorCode } = {}) {
      state.voice.asr.calls++;
      if (ok) state.voice.asr.success++;
      else {
        state.voice.asr.errors++;
        if (typeof errorCode === 'string' ? errorCode.trim() : errorCode) {
          incrementMap(state.voice.asr.errorCodes, errorCode);
        }
      }
      incrementMap(state.voice.asr.byProvider, provider);
      voiceAsrLatency.record(latencyMs);
    },

    recordVoiceTts({ latencyMs, ok = true, provider, chars = 0, errorCode } = {}) {
      state.voice.tts.calls++;
      if (ok) state.voice.tts.success++;
      else {
        state.voice.tts.errors++;
        if (typeof errorCode === 'string' ? errorCode.trim() : errorCode) {
          incrementMap(state.voice.tts.errorCodes, errorCode);
        }
      }
      state.voice.tts.chars += nonNegativeInt(chars);
      incrementMap(state.voice.tts.byProvider, provider);
      voiceTtsLatency.record(latencyMs);
    },

    snapshot() {
      const now = clock();
      const turns = state.agent.turns;
      const byCorpus = {};
      for (const [corpus, entry] of [...state.semantic.byCorpus.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        byCorpus[corpus] = {
          ...entry,
          hitRate: ratio(entry.hits, entry.total),
          degradeRate: ratio(entry.degraded, entry.total)
        };
      }
      const stepsDistribution = Object.fromEntries(
        [...state.agent.stepsDistribution.entries()].sort(([a], [b]) => Number(a) - Number(b))
      );
      return {
        startedAt: new Date(startedAt).toISOString(),
        collectedAt: new Date(now).toISOString(),
        uptimeMs: Math.max(0, now - startedAt),
        model: {
          calls: state.model.calls,
          success: state.model.success,
          errors: state.model.errors,
          retries: state.model.retries,
          errorCodes: mapToObject(state.model.errorCodes),
          latency: modelLatency.snapshot(),
          usage: { ...state.model.tokens }
        },
        embedding: {
          calls: state.embedding.calls,
          success: state.embedding.success,
          errors: state.embedding.errors,
          degraded: state.embedding.degraded,
          inputs: state.embedding.inputs,
          errorCodes: mapToObject(state.embedding.errorCodes),
          latency: embeddingLatency.snapshot(),
          usage: { ...state.embedding.tokens }
        },
        tokens: {
          promptTokens: state.model.tokens.promptTokens + state.embedding.tokens.promptTokens,
          completionTokens: state.model.tokens.completionTokens,
          reasoningTokens: state.model.tokens.reasoningTokens,
          totalTokens: state.model.tokens.totalTokens + state.embedding.tokens.totalTokens
        },
        semantic: {
          total: state.semantic.total,
          hits: state.semantic.hits,
          misses: state.semantic.misses,
          degraded: state.semantic.degraded,
          hitRate: ratio(state.semantic.hits, state.semantic.total),
          degradeRate: ratio(state.semantic.degraded, state.semantic.total),
          byCorpus
        },
        agent: {
          turns,
          completed: state.agent.completed,
          failed: state.agent.failed,
          cancelled: state.agent.cancelled,
          fastPath: state.agent.fastPath,
          slowPath: state.agent.slowPath,
          totalSteps: state.agent.totalSteps,
          avgSteps: turns ? Number((state.agent.totalSteps / turns).toFixed(2)) : 0,
          maxSteps: state.agent.maxSteps,
          stepsDistribution,
          toolCalls: state.agent.toolCalls,
          toolsByName: mapToObject(state.agent.toolsByName),
          latency: turnLatency.snapshot()
        },
        fallbacks: {
          total: state.fallbacks.total,
          rate: ratio(state.fallbacks.total, turns),
          byReason: mapToObject(state.fallbacks.byReason)
        },
        retries: {
          total: state.retries.total,
          turnsRetried: state.retries.turnsRetried,
          rate: ratio(state.retries.turnsRetried || state.retries.total, turns || state.model.calls),
          byKind: mapToObject(state.retries.byKind)
        },
        memorySummary: {
          attempts: state.memorySummary.attempts,
          success: state.memorySummary.success,
          failed: state.memorySummary.failed,
          skipped: state.memorySummary.skipped,
          successRate: ratio(state.memorySummary.success, state.memorySummary.attempts),
          errorCodes: mapToObject(state.memorySummary.errorCodes),
          latency: summaryLatency.snapshot()
        },
        voice: {
          asr: {
            calls: state.voice.asr.calls,
            success: state.voice.asr.success,
            errors: state.voice.asr.errors,
            errorCodes: mapToObject(state.voice.asr.errorCodes),
            byProvider: mapToObject(state.voice.asr.byProvider),
            latency: voiceAsrLatency.snapshot()
          },
          tts: {
            calls: state.voice.tts.calls,
            success: state.voice.tts.success,
            errors: state.voice.tts.errors,
            chars: state.voice.tts.chars,
            errorCodes: mapToObject(state.voice.tts.errorCodes),
            byProvider: mapToObject(state.voice.tts.byProvider),
            latency: voiceTtsLatency.snapshot()
          }
        }
      };
    },

    reset() {
      initState();
    }
  };
}

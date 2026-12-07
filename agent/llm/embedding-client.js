const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_MAX_BATCH_SIZE = 10;

function normalizeConfig(config = {}) {
  const baseUrl = String(config.baseUrl ?? config.EMBEDDING_BASE_URL ?? '').trim().replace(/\/+$/, '');
  const model = String(config.model ?? config.EMBEDDING_MODEL ?? '').trim();
  const apiKey = String(config.apiKey ?? config.EMBEDDING_API_KEY ?? '').trim();
  const rawTimeout = Number(config.timeoutMs ?? config.EMBEDDING_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  const timeoutMs = Number.isSafeInteger(rawTimeout) && rawTimeout >= 200 && rawTimeout <= 20000
    ? rawTimeout
    : DEFAULT_TIMEOUT_MS;
  const rawBatchSize = Number(config.maxBatchSize ?? config.EMBEDDING_MAX_BATCH_SIZE ?? DEFAULT_MAX_BATCH_SIZE);
  const maxBatchSize = Number.isSafeInteger(rawBatchSize) && rawBatchSize >= 1 && rawBatchSize <= 1000
    ? rawBatchSize
    : DEFAULT_MAX_BATCH_SIZE;
  const enabled = config.enabled === false ? false : Boolean(baseUrl && model);
  return { baseUrl, model, apiKey, timeoutMs, maxBatchSize, enabled };
}

function mergeUsage(acc, usage) {
  if (!usage || typeof usage !== 'object') return acc;
  const prompt = Number(usage.prompt_tokens);
  const total = Number(usage.total_tokens);
  const hasPrompt = Number.isFinite(prompt) && prompt >= 0;
  const hasTotal = Number.isFinite(total) && total >= 0;
  if (!hasPrompt && !hasTotal) return acc;
  const next = acc ?? { prompt_tokens: 0, total_tokens: 0 };
  if (hasPrompt) next.prompt_tokens += prompt;
  if (hasTotal) next.total_tokens += total;
  return next;
}

function toFloat32Vector(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const vec = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const val = Number(raw[i]);
    if (!Number.isFinite(val)) return null;
    vec[i] = val;
  }
  return vec;
}

export function createEmbeddingClient(config = {}, { fetch: fetchImpl = globalThis.fetch, metrics } = {}) {
  const settings = normalizeConfig(config);

  async function embed(inputs, { signal: externalSignal } = {}) {
    const list = Array.isArray(inputs) ? inputs : [inputs];
    if (!settings.enabled) {
      return {
        ok: false,
        degraded: true,
        reason: 'unconfigured',
        vectors: [],
        dims: 0,
        model: settings.model,
        usage: null,
        latencyMs: 0
      };
    }
    if (list.length === 0) {
      return {
        ok: true,
        degraded: false,
        reason: null,
        vectors: [],
        dims: 0,
        model: settings.model,
        usage: null,
        latencyMs: 0
      };
    }
    if (externalSignal?.aborted) {
      return {
        ok: false,
        degraded: true,
        reason: 'aborted',
        vectors: [],
        dims: 0,
        model: settings.model,
        usage: null,
        latencyMs: 0
      };
    }

    const started = Date.now();

    const fail = (reason, errorCode, extra = {}) => {
      const latencyMs = Date.now() - started;
      metrics?.recordEmbeddingCall({
        latencyMs,
        ok: false,
        inputs: list.length,
        degraded: true,
        errorCode
      });
      return {
        ok: false,
        degraded: true,
        reason,
        vectors: [],
        dims: 0,
        model: settings.model,
        usage: null,
        latencyMs,
        ...extra
      };
    };

    const vectors = [];
    let dims = 0;
    let usage = null;
    let reportedModel = settings.model;

    for (let offset = 0; offset < list.length; offset += settings.maxBatchSize) {
      if (externalSignal?.aborted) {
        return fail('aborted', 'EMBEDDING_ABORTED');
      }

      const batch = list.slice(offset, offset + settings.maxBatchSize);
      const timeoutSignal = AbortSignal.timeout(settings.timeoutMs);
      const signal = externalSignal ? AbortSignal.any([externalSignal, timeoutSignal]) : timeoutSignal;

      let response;
      try {
        response = await fetchImpl(`${settings.baseUrl}/embeddings`, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {})
          },
          body: JSON.stringify({
            model: settings.model,
            input: batch.map(item => String(item ?? ''))
          }),
          signal
        });
      } catch (error) {
        if (externalSignal?.aborted) return fail('aborted', 'EMBEDDING_ABORTED');
        if (timeoutSignal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
          return fail('timeout', 'EMBEDDING_TIMEOUT');
        }
        return fail('network_error', 'EMBEDDING_CONNECTION');
      }

      if (!response?.ok) {
        void response?.body?.cancel?.().catch(() => {});
        const status = Number(response?.status) || 0;
        return fail(`http_${status}`, `EMBEDDING_HTTP_${status}`, { status });
      }

      let payload;
      try {
        payload = await response.json();
      } catch (error) {
        if (externalSignal?.aborted) return fail('aborted', 'EMBEDDING_ABORTED');
        if (timeoutSignal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
          return fail('timeout', 'EMBEDDING_TIMEOUT');
        }
        return fail('invalid_json', 'EMBEDDING_RESPONSE');
      }

      if (payload?.error) {
        const code = Number(payload.error.code);
        if (Number.isInteger(code) && code >= 400 && code <= 599) {
          return fail(`http_${code}`, `EMBEDDING_HTTP_${code}`, { status: code });
        }
        return fail('upstream_error', 'EMBEDDING_UPSTREAM');
      }

      const data = Array.isArray(payload?.data) ? payload.data : null;
      if (!data || data.length !== batch.length) {
        return fail('invalid_payload', 'EMBEDDING_PAYLOAD');
      }

      const ordered = data.slice().sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0));
      for (const entry of ordered) {
        const vec = toFloat32Vector(entry?.embedding);
        if (!vec) return fail('invalid_vector', 'EMBEDDING_VECTOR');
        if (dims === 0) dims = vec.length;
        else if (vec.length !== dims) return fail('inconsistent_dims', 'EMBEDDING_DIMS');
        vectors.push(vec);
      }

      usage = mergeUsage(usage, payload?.usage);
      if (typeof payload?.model === 'string' && payload.model.trim()) {
        reportedModel = payload.model.trim();
      }
    }

    const latencyMs = Date.now() - started;
    metrics?.recordEmbeddingCall({
      latencyMs,
      ok: true,
      inputs: list.length,
      usage,
      degraded: false
    });

    return {
      ok: true,
      degraded: false,
      reason: null,
      vectors,
      dims,
      model: reportedModel,
      usage,
      latencyMs
    };
  }

  async function embedOne(text, options) {
    const result = await embed([text], options);
    return {
      ...result,
      vector: result.vectors[0] ?? null
    };
  }

  return {
    enabled: settings.enabled,
    baseUrl: settings.baseUrl,
    model: settings.model,
    timeoutMs: settings.timeoutMs,
    maxBatchSize: settings.maxBatchSize,
    embed,
    embedOne
  };
}

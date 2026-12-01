import { createHash } from 'node:crypto';
import { scoreLexical } from './lexical-fallback.js';

export function contentHash(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

export function toFloat32Array(vector) {
  if (vector instanceof Float32Array) return vector;
  if (Array.isArray(vector) || ArrayBuffer.isView(vector)) {
    return Float32Array.from(vector, Number);
  }
  return null;
}

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0 || !Number.isFinite(denom)) return 0;
  const raw = dot / denom;
  return Math.max(-1, Math.min(1, raw));
}

export function createSemanticIndex({ embeddingClient, persistence, model, alpha: defaultAlpha = 0.7 } = {}) {
  const corpora = new Map();

  function activeModel() {
    return String(model || embeddingClient?.model || '').trim();
  }

  function ensureCorpus(corpus) {
    let state = corpora.get(corpus);
    if (!state) {
      state = {
        corpus,
        hydratedModel: null,
        items: new Map()
      };
      corpora.set(corpus, state);
    }
    return state;
  }

  async function syncCorpus(corpus, items = [], { signal } = {}) {
    const state = ensureCorpus(corpus);
    const currentModel = activeModel();
    const list = Array.isArray(items) ? items : [];

    // Hydrate from optional persistence port when switching model or on first sync
    if (persistence?.loadCorpus && currentModel && state.hydratedModel !== currentModel) {
      try {
        const persisted = await persistence.loadCorpus(corpus, currentModel);
        for (const row of persisted ?? []) {
          const refId = String(row.refId ?? row.ref_id);
          const vec = toFloat32Array(row.vector);
          if (!vec || vec.length === 0) continue;
          const existing = state.items.get(refId);
          state.items.set(refId, {
            id: refId,
            text: existing?.text ?? '',
            terms: existing?.terms,
            metadata: existing?.metadata ?? {},
            contentHash: row.contentHash ?? row.content_hash,
            model: currentModel,
            vector: vec
          });
        }
        state.hydratedModel = currentModel;
      } catch {
        // Persistence failure does not block in-memory indexing or lexical fallback.
      }
    }

    const nextItems = new Map();
    const missing = [];
    let cachedCount = 0;

    for (const item of list) {
      const id = String(item.id);
      const text = String(item.text ?? '');
      const hash = contentHash(text);
      const prev = state.items.get(id);
      const canReuseVector = Boolean(
        currentModel
        && prev?.vector
        && prev.vector.length > 0
        && prev.contentHash === hash
        && prev.model === currentModel
      );

      const entry = {
        id,
        text,
        terms: item.terms,
        metadata: item.metadata ?? {},
        contentHash: hash,
        model: canReuseVector ? currentModel : null,
        vector: canReuseVector ? prev.vector : null
      };
      nextItems.set(id, entry);
      if (canReuseVector) cachedCount++;
      else missing.push(entry);
    }

    state.items = nextItems;

    if (!embeddingClient?.enabled || !currentModel) {
      return {
        corpus,
        total: list.length,
        cached: cachedCount,
        synced: 0,
        degraded: true,
        reason: 'unconfigured'
      };
    }

    let syncedCount = 0;
    let degraded = false;
    let reason = null;

    if (missing.length > 0) {
      const result = await embeddingClient.embed(missing.map(item => item.text), { signal });
      if (result.ok && result.vectors.length === missing.length) {
        const toUpsert = [];
        for (let i = 0; i < missing.length; i++) {
          const entry = missing[i];
          const vec = toFloat32Array(result.vectors[i]);
          if (!vec || vec.length === 0) continue;
          entry.vector = vec;
          entry.model = currentModel;
          syncedCount++;
          toUpsert.push({
            corpus,
            refId: entry.id,
            contentHash: entry.contentHash,
            model: currentModel,
            dims: vec.length,
            vector: vec
          });
        }
        if (persistence?.upsertVectors && toUpsert.length > 0) {
          try {
            await persistence.upsertVectors(toUpsert);
          } catch {
            // Keep vectors in memory even if DB write fails.
          }
        }
      } else {
        degraded = true;
        reason = result.reason ?? 'embedding_failed';
      }
    }

    if (persistence?.deleteStale && !degraded) {
      try {
        await persistence.deleteStale(corpus, currentModel, list.map(item => String(item.id)));
      } catch {
        // Non-fatal cleanup error.
      }
    }

    return {
      corpus,
      total: list.length,
      cached: cachedCount,
      synced: syncedCount,
      degraded,
      reason
    };
  }

  async function search(corpus, queryText, {
    topK = 4,
    minScore = 0.55,
    alpha = defaultAlpha,
    signal,
    filter,
    queryVector: providedQueryVector,
    degradeReason: providedDegradeReason
  } = {}) {
    const state = corpora.get(corpus);
    if (!state || state.items.size === 0 || typeof queryText !== 'string' || !queryText.trim()) {
      return {
        corpus,
        degraded: !embeddingClient?.enabled,
        degradeReason: embeddingClient?.enabled ? null : 'unconfigured',
        results: []
      };
    }

    const entries = [...state.items.values()].filter(entry => !filter || filter(entry));
    if (entries.length === 0) {
      return {
        corpus,
        degraded: !embeddingClient?.enabled,
        degradeReason: embeddingClient?.enabled ? null : 'unconfigured',
        results: []
      };
    }

    const lexicalRanked = scoreLexical(queryText, entries);
    const lexicalMap = new Map(lexicalRanked.map(item => [item.id, item.score]));

    const currentModel = activeModel();
    const hasVectors = Boolean(
      embeddingClient?.enabled
      && currentModel
      && entries.some(entry => entry.vector && entry.vector.length > 0 && entry.model === currentModel)
    );

    let queryVector = null;
    let degraded = false;
    let degradeReason = null;

    if (!embeddingClient?.enabled || !currentModel) {
      degraded = true;
      degradeReason = 'unconfigured';
    } else if (!hasVectors) {
      degraded = true;
      degradeReason = 'no_vectors';
    } else if (providedQueryVector !== undefined) {
      const converted = toFloat32Array(providedQueryVector);
      if (converted && converted.length > 0) {
        queryVector = converted;
      } else {
        degraded = true;
        degradeReason = providedDegradeReason ?? 'embedding_failed';
      }
    } else {
      const embedded = await embeddingClient.embed([queryText], { signal });
      if (embedded.ok && embedded.vectors[0]?.length > 0) {
        queryVector = toFloat32Array(embedded.vectors[0]);
      } else {
        degraded = true;
        degradeReason = embedded.reason ?? 'embedding_failed';
      }
    }

    const clampedAlpha = Math.max(0, Math.min(1, Number.isFinite(alpha) ? alpha : defaultAlpha));
    const scored = entries.map(entry => {
      const lexicalScore = lexicalMap.get(entry.id) ?? 0;
      let cosineScore = null;
      let score = lexicalScore;

      if (!degraded && queryVector && entry.vector && entry.vector.length === queryVector.length) {
        const rawCos = cosineSimilarity(queryVector, entry.vector);
        cosineScore = Number(Math.max(0, rawCos).toFixed(4));
        score = clampedAlpha * cosineScore + (1 - clampedAlpha) * lexicalScore;
      }

      return {
        id: entry.id,
        score: Number(Math.max(0, Math.min(1, score)).toFixed(4)),
        cosineScore,
        lexicalScore,
        text: entry.text,
        metadata: entry.metadata,
        doc: entry
      };
    });

    scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const results = scored.filter(item => item.score >= minScore).slice(0, topK);

    return {
      corpus,
      degraded,
      degradeReason,
      results
    };
  }

  return {
    syncCorpus,
    search,
    getCorpus: corpus => corpora.get(corpus) ?? null,
    clear: corpus => (corpus ? corpora.delete(corpus) : corpora.clear())
  };
}

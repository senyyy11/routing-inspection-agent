import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEmbeddingClient } from '../llm/embedding-client.js';
import { createPgVectorStore, migrateSemanticVectors } from '../backend/store/vector-store.js';
import { extractSynonyms, scoreLexical } from '../agent/semantic/lexical-fallback.js';
import { contentHash, cosineSimilarity, createSemanticIndex } from '../agent/semantic/vector-store.js';
import { buildPointDocs, detectionSeeds, intentSeeds, routeGroupSeeds } from '../agent/semantic/intent-seeds.js';
import { createSemanticMatcher } from '../agent/semantic/matcher.js';
import { createMetrics } from '../harness/metrics.js';
import { catalog } from '../backend/catalog.js';

const agentRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('embedding-client degrades cleanly when unconfigured, on timeout, abort, or HTTP error, and succeeds on batch', async () => {
  const metrics = createMetrics();

  // 1. Unconfigured
  const unconfigured = createEmbeddingClient({ baseUrl: '', model: '' }, { metrics });
  assert.equal(unconfigured.enabled, false);
  const unconfRes = await unconfigured.embed(['转角咖啡']);
  assert.equal(unconfRes.ok, false);
  assert.equal(unconfRes.degraded, true);
  assert.equal(unconfRes.reason, 'unconfigured');
  assert.deepEqual(unconfRes.vectors, []);

  // 2. Batch success (out-of-order index sorting + metrics recording)
  const requests = [];
  const okClient = createEmbeddingClient(
    { baseUrl: 'https://embed.example.com/v1/', model: 'text-embedding-3-small', apiKey: 'sk-emb', timeoutMs: 2000 },
    {
      metrics,
      fetch: async (url, init) => {
        requests.push({ url, init });
        return Response.json({
          model: 'text-embedding-3-small',
          usage: { prompt_tokens: 24, total_tokens: 24 },
          data: [
            { index: 1, embedding: [0, 1, 0] },
            { index: 0, embedding: [1, 0, 0] }
          ]
        });
      }
    }
  );
  assert.equal(okClient.enabled, true);
  const okRes = await okClient.embed(['第一句', '第二句']);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.degraded, false);
  assert.equal(okRes.dims, 3);
  assert.equal(okRes.vectors.length, 2);
  assert.ok(okRes.vectors[0] instanceof Float32Array);
  assert.deepEqual(Array.from(okRes.vectors[0]), [1, 0, 0]);
  assert.deepEqual(Array.from(okRes.vectors[1]), [0, 1, 0]);
  assert.equal(requests[0].url, 'https://embed.example.com/v1/embeddings');
  assert.equal(requests[0].init.headers.Authorization, 'Bearer sk-emb');

  // 3. HTTP error -> degraded, never throws
  const httpErrClient = createEmbeddingClient(
    { baseUrl: 'https://embed.example.com/v1', model: 'm1', timeoutMs: 2000 },
    {
      metrics,
      fetch: async () => new Response('rate limited', { status: 429 })
    }
  );
  const errRes = await httpErrClient.embed(['hello']);
  assert.equal(errRes.ok, false);
  assert.equal(errRes.degraded, true);
  assert.equal(errRes.reason, 'http_429');
  assert.equal(errRes.status, 429);

  // 4. Timeout -> degraded, never throws
  const timeoutClient = createEmbeddingClient(
    { baseUrl: 'https://embed.example.com/v1', model: 'm1', timeoutMs: 200 },
    {
      metrics,
      fetch: (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      })
    }
  );
  const timeoutRes = await timeoutClient.embed(['slow query']);
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.degraded, true);
  assert.equal(timeoutRes.reason, 'timeout');

  // 5. External AbortSignal -> degraded, never throws
  const abortController = new AbortController();
  abortController.abort(new Error('cancelled'));
  const abortRes = await okClient.embed(['aborted'], { signal: abortController.signal });
  assert.equal(abortRes.ok, false);
  assert.equal(abortRes.degraded, true);
  assert.equal(abortRes.reason, 'aborted');

  const snap = metrics.snapshot();
  assert.equal(snap.embedding.calls, 3);
  assert.equal(snap.embedding.success, 1);
  assert.equal(snap.embedding.errors, 2);
  assert.equal(snap.embedding.degraded, 2);
  assert.equal(snap.embedding.usage.totalTokens, 24);
  assert.equal(snap.embedding.errorCodes.EMBEDDING_HTTP_429, 1);
  assert.equal(snap.embedding.errorCodes.EMBEDDING_TIMEOUT, 1);
});

test('embedding-client automatically splits inputs into batches of at most 10, merges usage/order, and short-circuits on error', async () => {
  const metrics = createMetrics();
  const batchSizes = [];

  const batchClient = createEmbeddingClient(
    { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'text-embedding-v4', apiKey: 'sk-qwen', timeoutMs: 2000 },
    {
      metrics,
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        assert.ok(body.input.length <= 10, `batch exceeded 10 inputs: ${body.input.length}`);
        batchSizes.push(body.input.length);
        // Return reversed order within each batch to verify per-batch index sorting + cross-batch order preservation
        const data = body.input.map((text, idx) => ({
          index: idx,
          embedding: [Number(text.replace('item-', '')), idx]
        })).reverse();
        return Response.json({
          model: 'text-embedding-v4',
          usage: { prompt_tokens: body.input.length * 2, total_tokens: body.input.length * 2 },
          data
        });
      }
    }
  );
  assert.equal(batchClient.maxBatchSize, 10);

  // 25 inputs -> 3 batches (10, 10, 5)
  const inputs25 = Array.from({ length: 25 }, (_, i) => `item-${i}`);
  const res25 = await batchClient.embed(inputs25);
  assert.equal(res25.ok, true);
  assert.equal(res25.degraded, false);
  assert.equal(res25.dims, 2);
  assert.equal(res25.vectors.length, 25);
  assert.deepEqual(batchSizes, [10, 10, 5]);
  assert.deepEqual(res25.usage, { prompt_tokens: 50, total_tokens: 50 });
  for (let i = 0; i < 25; i++) {
    assert.equal(res25.vectors[i][0], i);
  }

  // Real intentSeeds corpus (67 items) -> every batch strictly <= 10
  const seedBatchSizes = [];
  const seedClient = createEmbeddingClient(
    { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'text-embedding-v4', timeoutMs: 2000 },
    {
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        assert.ok(body.input.length <= 10);
        seedBatchSizes.push(body.input.length);
        return Response.json({
          data: body.input.map((_, idx) => ({ index: idx, embedding: [1, 0, 0] }))
        });
      }
    }
  );
  const seedRes = await seedClient.embed(intentSeeds.map(s => s.text));
  assert.equal(seedRes.ok, true);
  assert.equal(seedRes.vectors.length, intentSeeds.length);
  assert.equal(seedBatchSizes.length, Math.ceil(intentSeeds.length / 10));
  assert.ok(seedBatchSizes.every(n => n >= 1 && n <= 10));

  // Cross-batch dimension mismatch -> fails cleanly and stops further batches
  let dimBatchCalls = 0;
  const mismatchClient = createEmbeddingClient(
    { baseUrl: 'https://embed.example.com/v1', model: 'm1', timeoutMs: 2000 },
    {
      fetch: async (_url, init) => {
        dimBatchCalls++;
        const body = JSON.parse(init.body);
        const dims = dimBatchCalls === 1 ? 3 : 4;
        return Response.json({
          data: body.input.map((_, idx) => ({ index: idx, embedding: Array(dims).fill(1) }))
        });
      }
    }
  );
  const mismatchRes = await mismatchClient.embed(inputs25);
  assert.equal(mismatchRes.ok, false);
  assert.equal(mismatchRes.degraded, true);
  assert.equal(mismatchRes.reason, 'inconsistent_dims');
  assert.equal(dimBatchCalls, 2);

  // Mid-batch HTTP error -> short-circuits and does not send remaining batches
  let errBatchCalls = 0;
  const failSecondBatch = createEmbeddingClient(
    { baseUrl: 'https://embed.example.com/v1', model: 'm1', timeoutMs: 2000 },
    {
      metrics,
      fetch: async (_url, init) => {
        errBatchCalls++;
        if (errBatchCalls === 2) return new Response('bad request', { status: 400 });
        const body = JSON.parse(init.body);
        return Response.json({
          data: body.input.map((_, idx) => ({ index: idx, embedding: [1, 0] }))
        });
      }
    }
  );
  const midFailRes = await failSecondBatch.embed(inputs25);
  assert.equal(midFailRes.ok, false);
  assert.equal(midFailRes.degraded, true);
  assert.equal(midFailRes.reason, 'http_400');
  assert.equal(midFailRes.status, 400);
  assert.equal(errBatchCalls, 2);

  const snap = metrics.snapshot();
  assert.equal(snap.embedding.calls, 2);
  assert.equal(snap.embedding.success, 1);
  assert.equal(snap.embedding.errors, 1);
  assert.equal(snap.embedding.usage.totalTokens, 50);
});

test('lexical-fallback matches colloquial points, detections, pinyin, and handles negation', () => {
  const pointDocs = buildPointDocs(catalog.points);

  const coffeeHits = scoreLexical('喝咖啡那块', pointDocs);
  assert.equal(coffeeHits[0].id, '1-3');
  assert.ok(coffeeHits[0].score >= 0.55 && coffeeHits[0].score <= 1, `unexpected coffee score: ${coffeeHits[0].score}`);

  const corridorHits = scoreLexical('篮球场喷泉过道', pointDocs);
  assert.equal(corridorHits[0].id, '2-3');
  assert.ok(corridorHits[0].score >= 0.55 && corridorHits[0].score <= 1, `unexpected corridor score: ${corridorHits[0].score}`);

  const pinyinHits = scoreLexical('kafeidian', pointDocs);
  assert.equal(pinyinHits[0].id, '1-3');
  assert.ok(pinyinHits[0].score >= 0.55);

  const leavesHits = scoreLexical('门口堆了不少树叶', detectionSeeds);
  assert.equal(leavesHits[0].doc.code, 'leaves');
  assert.ok(leavesHits[0].score >= 0.55);

  const fireHits = scoreLexical('看看有没有明火和火苗', detectionSeeds);
  assert.equal(fireHits[0].doc.code, 'fire');
  assert.ok(fireHits[0].score >= 0.55);

  const windowHits = scoreLexical('窗户关严了没', detectionSeeds);
  assert.equal(windowHits[0].doc.code, 'window');
  assert.ok(windowHits[0].score >= 0.55);

  const illegalParkingHits = scoreLexical('看看有没有车辆违停乱停车', detectionSeeds);
  assert.equal(illegalParkingHits[0].doc.code, 'illegal_parking');
  assert.equal(illegalParkingHits[0].doc.supported, false);

  // Negation: "不要取消，只查进度" must NOT emit positive syn_cancel and must rank query above cancel
  const negSyns = extractSynonyms('不要取消，只查进度');
  assert.equal(negSyns.has('syn_negated_cancel'), true);
  assert.equal(negSyns.has('syn_cancel'), false);

  const intentDocs = intentSeeds.map(s => ({ id: s.id, text: s.text, terms: [s.text], intent: s.intent }));
  const negIntentHits = scoreLexical('不要取消，只查进度', intentDocs);
  assert.equal(negIntentHits[0].doc.intent, 'query');
});

test('semantic vector-store computes exact Float32Array cosine, incremental content_hash caching, and hybrid scoring', async () => {
  assert.equal(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0])), 1);
  assert.equal(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([0, 1])), 0);
  assert.equal(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([-1, 0])), -1);
  assert.equal(cosineSimilarity(new Float32Array([0, 0]), new Float32Array([1, 0])), 0);
  assert.equal(contentHash('hello'), contentHash('hello'));
  assert.notEqual(contentHash('hello'), contentHash('world'));

  // In-memory persistence mock
  const persistedRows = new Map();
  const persistence = {
    async loadCorpus(corpus, model) {
      return [...persistedRows.values()].filter(r => r.corpus === corpus && r.model === model);
    },
    async upsertVectors(rows) {
      for (const row of rows) {
        persistedRows.set(`${row.corpus}:${row.refId}:${row.model}`, { ...row });
      }
      return rows.length;
    },
    async deleteStale(corpus, model, activeRefIds) {
      const keep = new Set(activeRefIds);
      let deleted = 0;
      for (const [key, row] of persistedRows.entries()) {
        if (row.corpus === corpus && row.model === model && !keep.has(row.refId)) {
          persistedRows.delete(key);
          deleted++;
        }
      }
      return deleted;
    }
  };

  const embedCalls = [];
  const vectorTable = {
    '转角咖啡 东区': [1, 0, 0],
    '停车区 南区': [0, 1, 0],
    '转角咖啡 东区 翻新': [0.9, 0.1, 0],
    '喝杯美式那块': [1, 0, 0]
  };
  let failEmbed = false;
  const fakeEmbedClient = {
    enabled: true,
    model: 'embed-v1',
    async embed(inputs) {
      embedCalls.push(inputs);
      if (failEmbed) return { ok: false, degraded: true, reason: 'timeout', vectors: [] };
      return {
        ok: true,
        degraded: false,
        vectors: inputs.map(text => new Float32Array(vectorTable[text] ?? [0, 0, 1]))
      };
    }
  };

  const index = createSemanticIndex({ embeddingClient: fakeEmbedClient, persistence, model: 'embed-v1', alpha: 0.7 });
  const items = [
    { id: 'p1', text: '转角咖啡 东区', terms: ['转角咖啡'] },
    { id: 'p7', text: '停车区 南区', terms: ['停车区'] }
  ];

  // First sync embeds both items
  const sync1 = await index.syncCorpus('point', items);
  assert.equal(sync1.synced, 2);
  assert.equal(sync1.cached, 0);
  assert.equal(embedCalls.length, 1);
  assert.equal(persistedRows.size, 2);

  // Second sync with identical items -> 0 embed calls (100% cache hit)
  const sync2 = await index.syncCorpus('point', items);
  assert.equal(sync2.synced, 0);
  assert.equal(sync2.cached, 2);
  assert.equal(embedCalls.length, 1);

  // Modify 1 item's text -> embeds ONLY that 1 item
  const updatedItems = [
    { id: 'p1', text: '转角咖啡 东区 翻新', terms: ['转角咖啡'] },
    { id: 'p7', text: '停车区 南区', terms: ['停车区'] }
  ];
  const sync3 = await index.syncCorpus('point', updatedItems);
  assert.equal(sync3.synced, 1);
  assert.equal(sync3.cached, 1);
  assert.deepEqual(embedCalls[1], ['转角咖啡 东区 翻新']);

  // Fresh index hydrates from persistence with 0 embed calls
  const indexRehydrated = createSemanticIndex({ embeddingClient: fakeEmbedClient, persistence, model: 'embed-v1', alpha: 0.7 });
  const sync4 = await indexRehydrated.syncCorpus('point', updatedItems);
  assert.equal(sync4.synced, 0);
  assert.equal(sync4.cached, 2);
  assert.equal(embedCalls.length, 2);

  // Hybrid search: cosine = 1.0 (for '转角咖啡 东区' restored) -> verify exact alpha * cosine + (1 - alpha) * lexical
  await index.syncCorpus('point', items);
  const res = await index.search('point', '喝杯美式那块', { topK: 2, minScore: 0.5, alpha: 0.7 });
  assert.equal(res.degraded, false);
  assert.equal(res.results[0].id, 'p1');
  assert.equal(res.results[0].cosineScore, 1);
  const expectedHybrid = Number((0.7 * 1 + 0.3 * res.results[0].lexicalScore).toFixed(4));
  assert.equal(res.results[0].score, expectedHybrid);

  // Embedding failure at query time -> automatic lexical degradation with degraded: true
  failEmbed = true;
  const degradedRes = await index.search('point', '放车的地方', { topK: 2, minScore: 0.5 });
  assert.equal(degradedRes.degraded, true);
  assert.equal(degradedRes.degradeReason, 'timeout');
  assert.equal(degradedRes.results[0].id, 'p7');
  assert.equal(degradedRes.results[0].cosineScore, null);
});

test('backend/store/vector-store emits postgres:16-alpine compatible SQL and Float32Array round-trip', async () => {
  const queries = [];
  const fakeDb = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('SELECT corpus')) {
        return {
          rows: [{
            corpus: 'point',
            ref_id: 'p1',
            content_hash: 'abc123',
            model: 'embed-v1',
            dims: 3,
            vector: [0.5, 0.25, 0.75],
            updated_at: '2026-11-28T00:00:00Z'
          }]
        };
      }
      return { rows: [], rowCount: 2 };
    }
  };

  await migrateSemanticVectors(fakeDb);
  assert.match(queries[0].sql, /CREATE TABLE IF NOT EXISTS inspection_semantic_vectors/);
  assert.match(queries[0].sql, /vector real\[\] NOT NULL/);
  assert.match(queries[0].sql, /PRIMARY KEY \(corpus, ref_id, model\)/);

  const pgStore = createPgVectorStore(fakeDb);
  const upserted = await pgStore.upsertVectors([{
    corpus: 'point',
    refId: 'p1',
    contentHash: 'abc123',
    model: 'embed-v1',
    dims: 3,
    vector: new Float32Array([0.5, 0.25, 0.75])
  }]);
  assert.equal(upserted, 1);
  assert.match(queries[1].sql, /ON CONFLICT \(corpus, ref_id, model\)/);
  assert.ok(Array.isArray(queries[1].params[5]), 'Float32Array must be serialized as plain number[] for pg real[]');
  assert.deepEqual(queries[1].params[5], [0.5, 0.25, 0.75]);

  const loaded = await pgStore.loadCorpus('point', 'embed-v1');
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].refId, 'p1');
  assert.ok(loaded[0].vector instanceof Float32Array);
  assert.deepEqual(Array.from(loaded[0].vector), [0.5, 0.25, 0.75]);

  const deleted = await pgStore.deleteStale('point', 'embed-v1', ['p1']);
  assert.equal(deleted, 2);
  assert.match(queries[3].sql, /NOT \(ref_id = ANY\(\$3::text\[\]\)\)/);
});

test('intent-seeds covers >= 8 seeds per intent and matcher runs both lexical degraded and vector hybrid modes', async () => {
  const counts = new Map();
  for (const seed of intentSeeds) {
    counts.set(seed.intent, (counts.get(seed.intent) ?? 0) + 1);
  }
  for (const intent of ['create', 'create_schedule', 'update_schedule', 'query', 'cancel', 'chat']) {
    assert.ok((counts.get(intent) ?? 0) >= 8, `expected >= 8 seeds for ${intent}, got ${counts.get(intent) ?? 0}`);
  }
  assert.ok(intentSeeds.some(s => s.isCounterExample && s.intent === 'query'));
  assert.equal(detectionSeeds.filter(d => d.supported).length, 3);
  assert.equal(detectionSeeds.some(d => d.code === 'illegal_parking' && !d.supported), true);
  assert.ok(routeGroupSeeds.length >= 7);

  // 1. Degraded (lexical-only) matcher
  const metrics = createMetrics();
  const lexicalMatcher = createSemanticMatcher({
    embeddingClient: createEmbeddingClient({ baseUrl: '', model: '' }),
    config: { minScore: 0.5, topK: 4 },
    metrics
  });

  const turn1 = await lexicalMatcher.matchTurn({
    text: '现在去105号楼南侧西看看窗户关没关',
    catalog,
    deviceId: 'dog-001',
    uiScopeArea: '105号楼'
  });
  assert.equal(turn1.degraded, true);
  assert.equal(turn1.degradeReason, 'unconfigured');
  assert.equal(typeof turn1.latencyMs, 'number');
  assert.equal(turn1.intents[0].intent, 'create');
  assert.equal(turn1.points[0].point_id, '1-1');
  assert.equal(turn1.points[0].match_by, 'semantic_lexical');
  assert.equal(turn1.detections[0].code, 'window');
  assert.ok(turn1.anchorTerms.includes('105号楼南侧西'));
  assert.ok(turn1.anchorTerms.includes('105号楼'));

  const negTurn = await lexicalMatcher.matchTurn({
    text: '不要取消，只查进度',
    catalog,
    deviceId: 'dog-001'
  });
  assert.equal(negTurn.intents[0].intent, 'query');
  assert.equal(negTurn.fewShots[0].isCounterExample, true);

  const negCreateAlarmTurn = await lexicalMatcher.matchTurn({
    text: '不用下发新任务，查一下设备有没有告警',
    catalog,
    deviceId: 'dog-001'
  });
  assert.equal(negCreateAlarmTurn.intents[0].intent, 'query');

  const negCreateScheduleListTurn = await lexicalMatcher.matchTurn({
    text: '别新建任务了，帮我看看有哪些定时巡检规则',
    catalog,
    deviceId: 'dog-001'
  });
  assert.equal(negCreateScheduleListTurn.intents[0].intent, 'query');

  const matchPts = await lexicalMatcher.matchPoints('喷泉过道', catalog.points, { deviceId: 'dog-001', minScore: 0.5 });
  assert.equal(matchPts.degraded, true);
  assert.equal(matchPts.candidates[0].point_id, '2-3');
  assert.equal(matchPts.candidates[0].name, '篮球场过道');

  const snap = metrics.snapshot();
  assert.ok(snap.semantic.total >= 5);
  assert.ok(snap.semantic.hits >= 3);
  assert.equal(snap.semantic.degraded, snap.semantic.total);

  // 2. Vector hybrid matcher (single query embed shared across all 4 corpora)
  let queryEmbedCount = 0;
  const hashVector = text => {
    const v = new Float32Array(6);
    if (/105号楼南侧西|window|窗/.test(text)) v[0] += 1;
    if (/违停|乱停车|illegal_parking/.test(text)) v[1] += 1;
    if (/国旗杆|旗杆|喷泉|落叶|leaves/.test(text)) v[2] += 1;
    if (/火情|起火|明火|咖啡厅/.test(text)) v[3] += 1;
    if (/篮球场过道|过道/.test(text)) v[4] += 1;
    if (/不要取消|只查|进度|状态|电量/.test(text)) v[5] += 1;
    if (v.every(x => x === 0)) v[0] = 0.01;
    return v;
  };
  const vectorClient = {
    enabled: true,
    model: 'mock-embed',
    async embed(inputs) {
      if (inputs.length === 1) queryEmbedCount++;
      return { ok: true, degraded: false, vectors: inputs.map(hashVector) };
    }
  };
  const hybridMatcher = createSemanticMatcher({
    embeddingClient: vectorClient,
    config: { minScore: 0.5, topK: 4, alpha: 0.7 }
  });
  const hybridTurn = await hybridMatcher.matchTurn({
    text: '国旗杆那边是不是落叶很多',
    catalog,
    deviceId: 'dog-001'
  });
  assert.equal(hybridTurn.degraded, false);
  assert.equal(hybridTurn.points[0].point_id, '3-3');
  assert.equal(hybridTurn.points[0].match_by, 'semantic_vector');
  assert.equal(hybridTurn.detections[0].code, 'leaves');
  assert.equal(queryEmbedCount, 1, 'matchTurn should embed the user query once and share across all corpora');
});

test('P2 semantic engine modules obey strict five-layer dependency boundaries', () => {
  const llmFile = readFileSync(resolve(agentRoot, 'llm/embedding-client.js'), 'utf8');
  assert.doesNotMatch(llmFile, /from\s+['"](?:\.\.\/(?:agent|harness|backend|ui)|pg|mqtt|node:http)/);

  for (const rel of [
    'agent/semantic/lexical-fallback.js',
    'agent/semantic/vector-store.js',
    'agent/semantic/intent-seeds.js',
    'agent/semantic/matcher.js'
  ]) {
    const content = readFileSync(resolve(agentRoot, rel), 'utf8');
    assert.doesNotMatch(
      content,
      /from\s+['"](?:\.\.\/\.\.\/(?:harness|backend|ui)|pg|pg-boss|mqtt|aedes|node:http|node:https|node:net)/,
      `${rel} must not import upper layers or infrastructure packages`
    );
  }
});

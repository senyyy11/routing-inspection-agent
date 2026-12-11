import assert from 'node:assert/strict';
import test from 'node:test';
import { catalog } from '../backend/catalog.js';
import { createAgent } from '../agent/pipeline.js';
import { resolveLocation } from '../agent/semantic/location-resolver.js';
import { createSemanticMatcher } from '../agent/semantic/matcher.js';
import { createInterpreter } from '../llm/chat-client.js';
import { createEmbeddingClient } from '../llm/embedding-client.js';
import { collectMentionSources, validateMentions } from '../llm/output-validator.js';
import { STATIC_INSTRUCTIONS_BYTES, assembleSystemPrompt } from '../llm/prompts/index.js';
import { createMetrics } from '../harness/metrics.js';
import { turnLogRecord } from '../harness/turn-log.js';
import { runSemanticEval } from '../scripts/eval-semantic.js';
import { runTask1Eval } from '../scripts/eval-task1.js';

test('P2 semantic evaluation covers >= 40 cases across lexical degraded and vector hybrid modes', async () => {
  const result = await runSemanticEval();
  assert.ok(result.totalCases >= 40, `expected >= 40 cases, got ${result.totalCases}`);

  const lex = result.lexicalDegraded;
  const vec = result.vectorHybrid;

  // Lexical degraded mode is the offline lower bound
  assert.equal(lex.degradedTurns, result.totalCases);
  assert.ok(lex.intentTopKRate >= 0.85, `lexical intentTopKRate too low: ${lex.intentTopKRate}`);
  assert.ok(lex.pointHitRate >= 0.85, `lexical pointHitRate too low: ${lex.pointHitRate}`);
  assert.ok(lex.detectionHitRate >= 0.9, `lexical detectionHitRate too low: ${lex.detectionHitRate}`);
  assert.equal(lex.negationAccuracy, 1, `lexical negation failures: ${JSON.stringify(lex.failures)}`);
  assert.equal(lex.e2ePassRate, 1, `lexical e2e failures: ${JSON.stringify(lex.failures)}`);

  // Vector hybrid mode runs non-degraded and stays >= lexical lower bound
  assert.equal(vec.degradedTurns, 0);
  assert.ok(vec.intentTopKRate >= lex.intentTopKRate, `vector intentTopKRate (${vec.intentTopKRate}) < lexical (${lex.intentTopKRate})`);
  assert.ok(vec.pointHitRate >= lex.pointHitRate, `vector pointHitRate (${vec.pointHitRate}) < lexical (${lex.pointHitRate})`);
  assert.ok(vec.detectionHitRate >= 0.9, `vector detectionHitRate too low: ${vec.detectionHitRate}`);
  assert.equal(vec.negationAccuracy, 1, `vector negation failures: ${JSON.stringify(vec.failures)}`);
  assert.equal(vec.e2ePassRate, 1, `vector e2e failures: ${JSON.stringify(vec.failures)}`);

  // Dynamic prompt slims bytes noticeably compared to static baseline
  assert.ok(lex.promptBytes.avgDynamicBytes < STATIC_INSTRUCTIONS_BYTES,
    `expected dynamic prompt (${lex.promptBytes.avgDynamicBytes}) < static (${STATIC_INSTRUCTIONS_BYTES})`);
  assert.ok(vec.promptBytes.avgDynamicBytes < STATIC_INSTRUCTIONS_BYTES,
    `expected dynamic prompt (${vec.promptBytes.avgDynamicBytes}) < static (${STATIC_INSTRUCTIONS_BYTES})`);
  assert.ok(lex.promptBytes.avgReductionPct >= 15, `expected >= 15% average byte reduction, got ${lex.promptBytes.avgReductionPct}%`);
});

test('semantic location candidates NEVER auto-resolve and lexical exact/alias still wins', async () => {
  // Even a single high-score semantic candidate must return ambiguous (never resolved).
  const colloquial = resolveLocation('树叶堆积那块', catalog.points, {
    deviceId: 'dog-001',
    semanticCandidates: [{ point_id: 'pt-leaves-001', name: '巡检点001-落叶', score: 0.99, match_by: 'semantic_vector' }]
  });
  assert.equal(colloquial.status, 'ambiguous');
  assert.equal(colloquial.candidates.length, 1);
  assert.equal(colloquial.candidates[0].point_id, 'pt-leaves-001');
  assert.equal(colloquial.candidates[0].match_by, 'semantic_vector');

  // Exact / alias matches still auto-resolve without interference.
  const exact = resolveLocation('巡检点001-落叶', catalog.points, {
    deviceId: 'dog-001',
    semanticCandidates: [{ point_id: 'pt-parking-001', name: '巡检点001-车位', score: 0.95, match_by: 'semantic_vector' }]
  });
  assert.equal(exact.status, 'resolved');
  assert.equal(exact.candidates[0].point_id, 'pt-leaves-001');
  assert.equal(exact.candidates[0].match_by, 'name');

  // End-to-end: colloquial point must produce locationChoice (ambiguous), NEVER a submit confirmation card.
  const matcher = createSemanticMatcher({
    embeddingClient: createEmbeddingClient({}),
    config: { minScore: 0.35, topK: 4 }
  });
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = async () => Response.json({
    model: 'test-model',
    choices: [{
      message: {
        content: JSON.stringify({
          intent: 'submit_task',
          mode: 'new',
          route: { selectors: [{ mode: 'explicit', points: ['树叶堆积那块'] }] },
          detections: ['leaves'],
          execute_at: 'immediate'
        })
      }
    }]
  });
  try {
    const session = { id: 'sem-safe', deviceId: 'dog-001', phase: 'draft', draft: {}, draftVersion: 0 };
    const agent = createAgent(catalog, createInterpreter(catalog, { MODEL_BASE_URL: 'https://test.invalid', MODEL_NAME: 'test-model' }), undefined, { semanticMatcher: matcher });
    const reply = await agent({
      session,
      text: '去树叶堆积那块查落叶',
      history: [],
      tools: { deviceStatus: async () => ({ state: 'idle', battery: 86, current_task: null, pending_tasks: [] }) }
    });
    assert.equal(reply.proposal, undefined, 'semantic-only candidate must never produce a confirmation card directly');
    assert.equal(reply.errorCode, 'POINT_AMBIGUOUS');
    assert.ok(reply.locationChoice?.candidates?.some(c => c.point_id === 'pt-leaves-001'), 'locationChoice must present 巡检点001-落叶 for user confirmation');
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

test('output-validator allows semantic anchor mentions while rejecting hallucinated locations', () => {
  const semanticContext = {
    anchorTerms: ['巡检点001-落叶', '1号落叶', '001枯叶']
  };
  const sources = collectMentionSources({
    text: '去树叶堆积那块查落叶',
    semanticContext
  });

  // Allowed: anchored by semantic recall
  assert.doesNotThrow(() => validateMentions({
    intent: 'create',
    route: { selectors: [{ mode: 'explicit', points: ['巡检点001-落叶'] }] }
  }, sources));

  // Rejected: hallucinated location neither in text nor in semantic anchors
  assert.throws(() => validateMentions({
    intent: 'create',
    route: { selectors: [{ mode: 'explicit', points: ['巡检点003-车位'] }] }
  }, sources), error => error.code === 'MODEL_LOCATION_MENTION');
});

test('chat-client retry includes semantic few-shots, forwards usage to metrics, and turnLogRecord logs semantic & usage', async () => {
  const metrics = createMetrics();
  const capturedBodies = [];
  let attempt = 0;
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    attempt++;
    capturedBodies.push(JSON.parse(init.body));
    if (attempt === 1) {
      return Response.json({
        model: 'test-model',
        usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 },
        choices: [{ message: { content: JSON.stringify({ intent: 'create', route: { selectors: [{ mode: 'explicit', points: ['不存在的虚构点'] }] } }) } }]
      });
    }
    return Response.json({
      model: 'test-model',
      usage: { prompt_tokens: 260, completion_tokens: 35, total_tokens: 295 },
      choices: [{ message: { content: JSON.stringify({ intent: 'create', route: { selectors: [{ mode: 'explicit', points: ['巡检点001-落叶'] }] } }) } }]
    });
  };

  try {
    const evidence = [];
    const interpret = createInterpreter(catalog, { MODEL_BASE_URL: 'https://test.invalid', MODEL_NAME: 'test-model' }, { metrics });
    const semanticContext = {
      degraded: true,
      degradeReason: 'unconfigured',
      intents: [{ intent: 'create', score: 0.78 }],
      fewShots: [{ text: '去巡检点001-落叶查落叶', intent: 'create', exampleOutput: { intent: 'submit_task', mode: 'new' } }],
      points: [{ point_id: 'pt-leaves-001', name: '巡检点001-落叶', region: '默认区域1', regions: ['默认区域1'], aliases: ['1号落叶'], score: 0.72 }],
      detections: [{ code: 'leaves', name: '落叶检测', score: 0.8 }],
      routeGroups: [],
      anchorTerms: ['巡检点001-落叶', '1号落叶']
    };
    evidence.push({ event: 'semantic_recall', detail: { degraded: true, intents: semanticContext.intents, points: semanticContext.points } });
    const result = await interpret({
      text: '去树叶堆积那块查落叶',
      session: { id: 'retry-chat', deviceId: 'dog-001', phase: 'draft', draft: {} },
      history: [],
      regions: ['默认区域1'],
      semanticContext,
      trace: (event, detail) => evidence.push({ event, detail })
    });

    assert.equal(result.input.intent, 'create');
    assert.equal(capturedBodies.length, 2);
    const retryPrompt = capturedBodies[1].messages.at(-1).content;
    assert.match(retryPrompt, /MODEL_LOCATION_MENTION/);
    assert.match(retryPrompt, /去巡检点001-落叶查落叶/);

    const snap = metrics.snapshot();
    assert.equal(snap.model.calls, 2);
    assert.equal(snap.model.retries, 1);
    assert.equal(snap.tokens.promptTokens, 460);
    assert.equal(snap.tokens.completionTokens, 55);
    assert.equal(snap.tokens.totalTokens, 515);

    const record = turnLogRecord({
      event: 'inspection_turn',
      chatId: 'retry-chat',
      turnId: 'turn-1',
      deviceId: 'dog-001',
      text: '去树叶堆积那块查落叶',
      evidence,
      reply: '请确认点位'
    });
    assert.equal(record.semantic.degraded, true);
    assert.ok(record.semantic.prompt_bytes < STATIC_INSTRUCTIONS_BYTES);
    assert.deepEqual(record.usage, { promptTokens: 460, completionTokens: 55, totalTokens: 515, reasoningTokens: 0 });

    // Backward compatibility: old turn events without semantic/usage still format cleanly.
    const legacyRecord = turnLogRecord({
      event: 'inspection_turn',
      chatId: 'old-chat',
      turnId: 'old-1',
      deviceId: 'dog-001',
      text: '你好',
      evidence: [],
      reply: '你好'
    });
    assert.equal(legacyRecord.semantic, undefined);
    assert.equal(legacyRecord.usage, undefined);
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

test('dynamic prompt falls back to full static instructions when no semanticContext is supplied and Task 1 48 cases stay 100%', async () => {
  const fallback = assembleSystemPrompt();
  assert.equal(fallback.bytes, STATIC_INSTRUCTIONS_BYTES);
  assert.deepEqual(fallback.sections, ['base', 'intent', 'query', 'route', 'schedule']);

  const task1 = await runTask1Eval({ dryRun: true });
  assert.equal(task1.total, 48);
  assert.equal(task1.passRate, 1);
});

import { createSemanticIndex } from './vector-store.js';
import { buildDetectionDocs, buildPointDocs, buildRouteGroupDocs, intentSeeds } from './intent-seeds.js';

const DEFAULT_MIN_SCORE = 0.55;
const DEFAULT_TOP_K = 4;
const DEFAULT_ALPHA = 0.7;

function regionsOf(point) {
  if (!point || typeof point !== 'object') return [];
  if (Array.isArray(point.regions) && point.regions.length > 0) {
    return point.regions.filter(r => typeof r === 'string' && r.trim()).map(r => r.trim());
  }
  const single = point.region ?? point.area;
  return typeof single === 'string' && single.trim() ? [single.trim()] : [];
}

function filterEligiblePoints(points = [], { deviceId, region } = {}) {
  return (Array.isArray(points) ? points : []).filter(point => (
    point
    && point.status !== 'disabled'
    && (!region || regionsOf(point).includes(region))
    && (!deviceId || !Array.isArray(point.available_on) || point.available_on.length === 0 || point.available_on.includes(deviceId))
  ));
}

function buildIntentDocs() {
  return intentSeeds.map(seed => ({
    id: seed.id,
    text: seed.text,
    terms: [seed.text],
    metadata: {
      intent: seed.intent,
      ruleGroup: seed.ruleGroup,
      isCounterExample: Boolean(seed.isCounterExample),
      note: seed.note ?? null,
      exampleOutput: seed.exampleOutput ?? null
    }
  }));
}

export function createSemanticMatcher({
  embeddingClient,
  persistence,
  config = {},
  metrics,
  index: providedIndex
} = {}) {
  const defaultMinScore = Number.isFinite(Number(config.minScore)) ? Number(config.minScore) : DEFAULT_MIN_SCORE;
  const defaultTopK = Number.isSafeInteger(Number(config.topK)) && Number(config.topK) > 0
    ? Number(config.topK)
    : DEFAULT_TOP_K;
  const defaultAlpha = Number.isFinite(Number(config.alpha)) ? Number(config.alpha) : DEFAULT_ALPHA;

  const index = providedIndex ?? createSemanticIndex({
    embeddingClient,
    persistence,
    model: embeddingClient?.model,
    alpha: defaultAlpha
  });

  const staticIntentDocs = buildIntentDocs();

  let staticSyncedKey = null;
  let lastPointsKey = null;
  let lastDetectionsKey = null;
  let lastRouteGroupsKey = null;

  function currentSyncKey() {
    return `${embeddingClient?.enabled ? 'on' : 'off'}:${embeddingClient?.model ?? ''}`;
  }

  async function ensureStaticCorpora({ signal } = {}) {
    const key = currentSyncKey();
    if (staticSyncedKey === key) return;
    const intentSync = await index.syncCorpus('intent', staticIntentDocs, { signal });
    // Cache key only if embeddings were not transiently degraded while enabled
    if (!embeddingClient?.enabled || !intentSync.degraded) {
      staticSyncedKey = key;
    }
  }

  async function ensurePointCorpus(points = [], { signal } = {}) {
    const docs = buildPointDocs(points);
    const signature = `${currentSyncKey()}:${docs.map(d => `${d.id}=${d.text}`).join('|')}`;
    if (lastPointsKey === signature) return;
    const sync = await index.syncCorpus('point', docs, { signal });
    if (!embeddingClient?.enabled || !sync.degraded) {
      lastPointsKey = signature;
    }
  }

  async function ensureDetectionCorpus(catalog = {}, { signal } = {}) {
    const docs = buildDetectionDocs(catalog);
    const signature = `${currentSyncKey()}:${docs.map(d => `${d.id}=${d.metadata.supported}:${d.text}`).join('|')}`;
    if (lastDetectionsKey === signature) return;
    const sync = await index.syncCorpus('detection', docs, { signal });
    if (!embeddingClient?.enabled || !sync.degraded) {
      lastDetectionsKey = signature;
    }
  }

  async function ensureRouteGroupCorpus(catalog = {}, { signal } = {}) {
    const docs = buildRouteGroupDocs(catalog);
    const signature = `${currentSyncKey()}:${docs.map(d => `${d.id}=${d.text}`).join('|')}`;
    if (lastRouteGroupsKey === signature) return;
    const sync = await index.syncCorpus('route_group', docs, { signal });
    if (!embeddingClient?.enabled || !sync.degraded) {
      lastRouteGroupsKey = signature;
    }
  }

  async function syncCatalog(catalog = {}, { signal } = {}) {
    await Promise.all([
      ensureStaticCorpora({ signal }),
      ensurePointCorpus(catalog?.points ?? [], { signal }),
      ensureDetectionCorpus(catalog, { signal }),
      ensureRouteGroupCorpus(catalog, { signal })
    ]);
  }

  async function matchPoints(query, points = [], {
    limit = 5,
    minScore = defaultMinScore,
    alpha = defaultAlpha,
    deviceId,
    region,
    signal
  } = {}) {
    if (typeof query !== 'string' || !query.trim()) {
      return { degraded: !embeddingClient?.enabled, degradeReason: embeddingClient?.enabled ? null : 'unconfigured', candidates: [] };
    }
    const eligible = filterEligiblePoints(points, { deviceId, region });
    if (eligible.length === 0) {
      return { degraded: !embeddingClient?.enabled, degradeReason: embeddingClient?.enabled ? null : 'unconfigured', candidates: [] };
    }
    const eligibleIds = new Set(eligible.map(point => String(point.point_id ?? point.id)));
    await ensurePointCorpus(points, { signal });

    const searchRes = await index.search('point', query, {
      topK: limit,
      minScore,
      alpha,
      signal,
      filter: entry => eligibleIds.has(entry.id)
    });

    const candidates = searchRes.results.map(hit => ({
      point_id: hit.metadata.point_id,
      name: hit.metadata.name,
      number: hit.metadata.number,
      regions: hit.metadata.regions ?? (hit.metadata.region ? [hit.metadata.region] : []),
      region: hit.metadata.region,
      type: hit.metadata.type,
      capabilities: hit.metadata.capabilities ?? [],
      detection: hit.metadata.detection,
      aliases: hit.metadata.aliases,
      score: hit.score,
      cosineScore: hit.cosineScore,
      lexicalScore: hit.lexicalScore,
      match_by: searchRes.degraded ? 'semantic_lexical' : 'semantic_vector'
    }));

    metrics?.recordSemanticRecall({
      corpus: 'point',
      hit: candidates.length > 0,
      degraded: searchRes.degraded
    });

    return {
      degraded: searchRes.degraded,
      degradeReason: searchRes.degradeReason,
      candidates
    };
  }

  async function matchTurn({
    text,
    catalog = {},
    deviceId,
    uiScopeArea,
    signal,
    topK = defaultTopK,
    minScore = defaultMinScore,
    alpha = defaultAlpha
  } = {}) {
    const started = Date.now();
    if (typeof text !== 'string' || !text.trim()) {
      return {
        degraded: !embeddingClient?.enabled,
        degradeReason: embeddingClient?.enabled ? null : 'unconfigured',
        latencyMs: 0,
        intents: [],
        fewShots: [],
        points: [],
        detections: [],
        routeGroups: [],
        anchorTerms: []
      };
    }

    const catalogPoints = Array.isArray(catalog?.points) ? catalog.points : [];
    const eligiblePoints = filterEligiblePoints(catalogPoints, { deviceId });
    const eligiblePointIds = new Set(eligiblePoints.map(point => String(point.point_id ?? point.id)));

    await syncCatalog(catalog, { signal });

    // Embed user text once per turn and share across all corpora
    let sharedQueryVector;
    let sharedDegradeReason;
    if (embeddingClient?.enabled) {
      const embedded = await embeddingClient.embed([text], { signal });
      if (embedded.ok && embedded.vectors[0]?.length > 0) {
        sharedQueryVector = embedded.vectors[0];
      } else {
        sharedQueryVector = null;
        sharedDegradeReason = embedded.reason ?? 'embedding_failed';
      }
    }

    const sharedOpts = sharedQueryVector !== undefined
      ? { queryVector: sharedQueryVector, degradeReason: sharedDegradeReason }
      : {};

    const [intentRes, pointRes, detectionRes, routeGroupRes] = await Promise.all([
      index.search('intent', text, { topK, minScore, alpha, signal, ...sharedOpts }),
      eligiblePointIds.size > 0
        ? index.search('point', text, {
          topK: Math.max(topK, 5),
          minScore,
          alpha,
          signal,
          filter: entry => eligiblePointIds.has(entry.id),
          ...sharedOpts
        })
        : Promise.resolve({
          corpus: 'point',
          degraded: !embeddingClient?.enabled || sharedQueryVector === null,
          degradeReason: !embeddingClient?.enabled ? 'unconfigured' : (sharedDegradeReason ?? null),
          results: []
        }),
      index.search('detection', text, { topK: 3, minScore, alpha, signal, ...sharedOpts }),
      index.search('route_group', text, { topK: 3, minScore, alpha, signal, ...sharedOpts })
    ]);

    // Aggregate intent candidates by highest scoring seed per intent
    const intentMap = new Map();
    const fewShots = intentRes.results.map(hit => {
      const intent = hit.metadata.intent;
      const existing = intentMap.get(intent);
      if (!existing || hit.score > existing.score) {
        intentMap.set(intent, {
          intent,
          score: hit.score,
          ruleGroup: hit.metadata.ruleGroup,
          topSeedId: hit.id,
          hasCounterExample: Boolean(hit.metadata.isCounterExample)
        });
      }
      return {
        id: hit.id,
        intent,
        ruleGroup: hit.metadata.ruleGroup,
        text: hit.text,
        score: hit.score,
        cosineScore: hit.cosineScore,
        lexicalScore: hit.lexicalScore,
        isCounterExample: Boolean(hit.metadata.isCounterExample),
        note: hit.metadata.note,
        exampleOutput: hit.metadata.exampleOutput
      };
    });
    const intents = [...intentMap.values()].sort((a, b) => b.score - a.score || a.intent.localeCompare(b.intent));

    const points = pointRes.results.map(hit => {
      const pointRegions = hit.metadata.regions ?? (hit.metadata.region ? [hit.metadata.region] : []);
      return {
        point_id: hit.metadata.point_id,
        name: hit.metadata.name,
        number: hit.metadata.number,
        regions: pointRegions,
        region: hit.metadata.region,
        type: hit.metadata.type,
        capabilities: hit.metadata.capabilities ?? [],
        detection: hit.metadata.detection,
        aliases: hit.metadata.aliases,
        inScope: uiScopeArea ? (pointRegions.includes(uiScopeArea) || hit.metadata.region === uiScopeArea) : true,
        score: hit.score,
        cosineScore: hit.cosineScore,
        lexicalScore: hit.lexicalScore,
        match_by: pointRes.degraded ? 'semantic_lexical' : 'semantic_vector'
      };
    });

    const detections = detectionRes.results.map(hit => ({
      code: hit.metadata.code,
      name: hit.metadata.name,
      supported: hit.metadata.supported,
      score: hit.score,
      cosineScore: hit.cosineScore,
      lexicalScore: hit.lexicalScore
    }));

    const routeGroups = routeGroupRes.results.map(hit => ({
      id: hit.id,
      name: hit.metadata.name,
      scopeType: hit.metadata.scopeType,
      filter: hit.metadata.filter,
      description: hit.metadata.description,
      score: hit.score,
      cosineScore: hit.cosineScore,
      lexicalScore: hit.lexicalScore
    }));

    // Build anchorTerms for output-validator relaxed mention checking
    const anchorSet = new Set();
    for (const point of points) {
      if (point.name) anchorSet.add(point.name);
      if (point.number) anchorSet.add(point.number);
      if (point.region) anchorSet.add(point.region);
      for (const r of point.regions ?? []) {
        if (r) anchorSet.add(r);
      }
      for (const alias of point.aliases ?? []) {
        if (alias) anchorSet.add(alias);
      }
    }
    for (const group of routeGroups) {
      if (group.name) anchorSet.add(group.name);
      if (group.filter?.region) anchorSet.add(group.filter.region);
    }

    const degraded = Boolean(intentRes.degraded || pointRes.degraded || detectionRes.degraded || routeGroupRes.degraded);
    const degradeReason = intentRes.degradeReason ?? pointRes.degradeReason ?? detectionRes.degradeReason ?? routeGroupRes.degradeReason ?? null;

    metrics?.recordSemanticRecall({ corpus: 'intent', hit: fewShots.length > 0, degraded: intentRes.degraded });
    metrics?.recordSemanticRecall({ corpus: 'point', hit: points.length > 0, degraded: pointRes.degraded });
    metrics?.recordSemanticRecall({ corpus: 'detection', hit: detections.length > 0, degraded: detectionRes.degraded });
    metrics?.recordSemanticRecall({ corpus: 'route_group', hit: routeGroups.length > 0, degraded: routeGroupRes.degraded });

    return {
      degraded,
      degradeReason,
      latencyMs: Date.now() - started,
      intents,
      fewShots,
      points,
      detections,
      routeGroups,
      anchorTerms: [...anchorSet]
    };
  }

  return {
    index,
    syncCatalog,
    matchTurn,
    matchPoints
  };
}

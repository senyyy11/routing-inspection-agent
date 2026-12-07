import { pinyin } from 'pinyin-pro';

export function locationThresholds(env = {}) {
  const config = { minimum: Number(env.POINT_RESOLVE_MIN_SCORE ?? 0.66),
    automatic: Number(env.POINT_RESOLVE_AUTO_SCORE ?? 0.9), margin: Number(env.POINT_RESOLVE_MARGIN ?? 0.1) };
  if (!(config.minimum > 0 && config.minimum <= config.automatic && config.automatic <= 1
    && config.margin > 0 && config.margin <= 1)) throw new Error('点位解析阈值配置无效。');
  return config;
}

const defaults = locationThresholds();
const cnDigits = { 零: '0', 一: '1', 二: '2', 两: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9' };
const normalizeNumbers = value => value
  .replace(/([一二两三四五六七八九])百零([一二两三四五六七八九])/g, (_, a, b) => `${cnDigits[a]}0${cnDigits[b]}`)
  .replace(/([零一二两三四五六七八九]{2,3})(?=号)/g, match => [...match].map(ch => cnDigits[ch] ?? ch).join(''))
  .replace(/([零一二两三四五六七八九])(?=号点?)/g, (_, ch) => cnDigits[ch] ?? ch);
const normalize = value => normalizeNumbers(value.normalize('NFKC').toLowerCase()).replace(/[^\p{L}\p{N}]/gu, '');
const digitsOf = value => value.match(/\d+/g)?.join(',') ?? '';
const synonymous = value => value.replace(/咖啡[厅馆店]/g, '咖啡').replace(/停车[场区]/g, '停车');
const phonetic = value => normalize(pinyin(value, { toneType: 'none' }));
const idOf = point => point.point_id ?? point.id;

export function regionsOf(point) {
  if (!point) return [];
  if (Array.isArray(point.regions) && point.regions.length) {
    return [...new Set(point.regions.filter(r => typeof r === 'string' && r.trim()).map(r => r.trim()))];
  }
  const single = point.region ?? point.area;
  return typeof single === 'string' && single.trim() ? [single.trim()] : [];
}

export function capabilitiesOf(point) {
  if (!point) return [];
  if (Array.isArray(point.capabilities)) {
    return [...new Set(point.capabilities.filter(c => typeof c === 'string' && c.trim()).map(c => c.trim()))];
  }
  if (typeof point.detection === 'string' && point.detection.trim()) {
    return [point.detection.trim()];
  }
  return [];
}

const regionOf = point => point.region ?? point.area ?? regionsOf(point).join('、');

export function availablePoints(points, { deviceId, region } = {}) {
  return points.filter(point => point.status !== 'disabled'
    && (!region || regionsOf(point).includes(region))
    && (!deviceId || !point.available_on?.length || point.available_on.includes(deviceId)));
}

export function changedLocation(commandPoints, catalogPoints, deviceId) {
  const available = new Map(availablePoints(catalogPoints, { deviceId }).map(point => [idOf(point), point]));
  return commandPoints.find(item => {
    const point = available.get(item.pointId);
    if (!point) return true;
    const pointHasCoords = Number.isFinite(point.lat) && Number.isFinite(point.lng);
    const itemHasCoords = Number.isFinite(item.lat) && Number.isFinite(item.lng);
    if (pointHasCoords !== itemHasCoords) return true;
    if (pointHasCoords && (point.lat !== item.lat || point.lng !== item.lng)) return true;
    const caps = capabilitiesOf(point);
    if (Array.isArray(item.detections)) {
      return item.detections.some(det => !caps.includes(det));
    }
    if (typeof item.detection === 'string' && item.detection) {
      return point.detection !== item.detection && !caps.includes(item.detection);
    }
    return false;
  });
}

function candidate(point, score, matchBy) {
  const regions = regionsOf(point);
  return { point_id: idOf(point), name: point.name, number: point.number, region: regionOf(point),
    regions, type: point.type, score, match_by: matchBy };
}

function editDistance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min(next[j - 1] + 1, row[j] + 1,
      row[j - 1] + Number(a[i - 1] !== b[j - 1])));
    row = next;
  }
  return row[b.length];
}

function rank(query, term, queryPinyin) {
  const key = normalize(term);
  if (!key) return [0, 'fuzzy'];
  if (query === key) return [0.97, 'normalized'];
  if (synonymous(query) === synonymous(key)) return [0.93, 'synonym'];
  if (queryPinyin && queryPinyin === phonetic(term)) return [/^[a-z]{5,}$/.test(query) ? 0.93 : 0.76, 'pinyin'];
  const qDigits = digitsOf(query), kDigits = digitsOf(key);
  if (qDigits && kDigits && qDigits !== kDigits) return [0, 'fuzzy'];
  const min = Math.min(query.length, key.length);
  const max = Math.max(query.length, key.length);
  if (min >= 2 && (query.includes(key) || key.includes(query))) return [0.66 + 0.17 * min / max, 'contains'];
  if (min >= 3) {
    const distance = editDistance(query, key);
    if (distance <= Math.min(2, Math.floor(max / 3))) return [0.86 - 0.12 * distance / max, 'edit_distance'];
  }
  return [0, 'fuzzy'];
}

export function locationOptions(points, scope, { query = '', selected, matches = [], limit = 5 } = {}) {
  const q = synonymous(normalize(query));
  const preferred = new Map(matches.map(item => [item.point_id, item]));
  const selectedRegions = selected?.regions ?? (selected?.region ? [selected.region] : []);
  const scored = availablePoints(points, scope).filter(point => idOf(point) !== selected?.point_id).map(point => ({
    item: preferred.get(idOf(point)) ?? candidate(point, 0, 'suggestion'),
    priority: (selectedRegions.some(r => regionsOf(point).includes(r)) ? 2 : 0) + (selected?.type === point.type ? 2 : 0)
      + (q && point.type && q.includes(synonymous(normalize(point.type))) ? 3 : 0)
  }));
  return scored.sort((a, b) => b.item.score - a.item.score || b.priority - a.priority)
    .slice(0, limit).map(entry => entry.item);
}

export function resolveLocation(query, points, {
  deviceId, region, scope_area, includeUnavailable = false, thresholds = defaults, semanticCandidates = []
} = {}) {
  if (scope_area) {
    const insidePoints = points.filter(point => regionsOf(point).includes(scope_area));
    const insideIds = new Set(insidePoints.map(idOf));
    const insideSemantic = (semanticCandidates ?? []).filter(item => insideIds.has(item.point_id ?? item.id ?? item.refId));
    const inside = resolveLocation(query, insidePoints, { deviceId, includeUnavailable, thresholds, semanticCandidates: insideSemantic });
    if (inside.status !== 'not_found') return inside;
    const outsidePoints = points.filter(point => !regionsOf(point).includes(scope_area));
    const outsideIds = new Set(outsidePoints.map(idOf));
    const outsideSemantic = (semanticCandidates ?? []).filter(item => outsideIds.has(item.point_id ?? item.id ?? item.refId));
    const outside = resolveLocation(query, outsidePoints, { deviceId, includeUnavailable, thresholds, semanticCandidates: outsideSemantic });
    return outside.status !== 'not_found' ? { ...outside, status: 'out_of_scope' } : inside;
  }
  const scope = { deviceId, region };
  const eligible = includeUnavailable ? points : availablePoints(points, scope);
  const identifier = points.find(point => query === idOf(point));
  if (identifier) return eligible.includes(identifier)
    ? { query, status: 'resolved', candidates: [candidate(identifier, 1, 'id')] }
    : { query, status: 'not_found', candidates: locationOptions(points, scope, { query }) };
  const exact = points.flatMap(point => {
    const method = query === point.number ? 'id' : query === point.name ? 'name'
      : point.aliases?.includes(query) ? 'alias' : null;
    return method ? [{ point, method }] : [];
  });
  if (exact.length) {
    const matches = exact.filter(({ point }) => eligible.includes(point)).map(({ point, method }) => candidate(point, 1, method));
    if (!matches.length) return { query, status: 'not_found', candidates: locationOptions(points, scope, { query }) };
    return { query, status: matches.length === 1 ? 'resolved' : 'ambiguous', candidates: matches.slice(0, 5) };
  }

  const key = normalize(query);
  if ([...key].length === 1) {
    const partial = eligible.filter(point => [point.name, ...(point.aliases ?? [])].some(term => normalize(term).includes(key)));
    if (partial.length > 1) return { query, status: 'ambiguous', candidates: partial.slice(0, 5).map(point => candidate(point, 0.68, 'contains')) };
  }
  const queryPinyin = key.length >= 2 ? phonetic(query) : '';
  const matches = key ? eligible.map(point => {
    let best = [0, 'fuzzy'];
    for (const term of [point.name, point.number, ...(point.aliases ?? [])].filter(Boolean)) {
      const match = rank(key, term, queryPinyin);
      if (match[0] > best[0]) best = match;
    }
    return candidate(point, ...best);
  }).filter(item => item.score >= thresholds.minimum).sort((a, b) => b.score - a.score) : [];
  const [first, second] = matches;
  const lexicalResolved = Boolean(first && first.score >= thresholds.automatic && (!second || first.score - second.score >= thresholds.margin));
  if (lexicalResolved) {
    return { query, status: 'resolved', candidates: matches.slice(0, 5) };
  }

  // Only merge semantic candidates when lexical matching did not reach the automatic threshold.
  // Semantic candidates NEVER auto-resolve; they always surface as 'ambiguous' for explicit user confirmation.
  const eligibleById = new Map(eligible.map(point => [idOf(point), point]));
  const lexicalIds = new Set(matches.map(item => item.point_id));
  const semanticExtras = [];
  const seenSemantic = new Set();
  for (const item of semanticCandidates ?? []) {
    const pid = item?.point_id ?? item?.id ?? item?.refId;
    if (!pid || lexicalIds.has(pid) || seenSemantic.has(pid)) continue;
    const point = eligibleById.get(pid);
    if (!point) continue;
    const score = Number(item.score ?? 0);
    if (!Number.isFinite(score) || score <= 0) continue;
    seenSemantic.add(pid);
    semanticExtras.push(candidate(point, Number(score.toFixed(4)), item.match_by ?? (item.degraded ? 'semantic_lexical' : 'semantic')));
  }
  semanticExtras.sort((a, b) => b.score - a.score);
  const merged = [...matches, ...semanticExtras];
  if (!merged.length) return { query, status: 'not_found', candidates: locationOptions(points, scope, { query }) };
  return { query, status: 'ambiguous', candidates: merged.slice(0, 5) };
}

import { resolveDeviceScope } from '../device-scope.js';
import { availablePoints, capabilitiesOf, regionsOf } from '../semantic/location-resolver.js';
import { catalogDetectionDefs, expandRoute, getDefaultRoutes, migrateRoute, routeForExecution } from '../route/route-selector.js';
import { inspectionSkill, priorities, priorityLabel } from '../inspection-skill.js';
import { slotFields } from '../../llm/output-validator.js';

export { slotFields };

// Initial prompt + 2 follow-ups = 3 prompts total; if still unanswered on the next turn, apply default fallback.
export const MAX_CLARIFY_PROMPTS = 3;
export const MAX_GLOBAL_DETECTIONS = 1;

function globalConflictError(globalCodes, catalog, extra = {}) {
  const defs = catalogDetectionDefs(catalog);
  const labels = globalCodes.map(code => {
    const name = defs[code]?.name ?? catalog?.detections?.[code] ?? code;
    return /检测$|报警$/u.test(name) ? name : `${name}检测`;
  });
  return {
    code: 'GLOBAL_DETECTION_CONFLICT',
    detections: globalCodes,
    text: `机器狗单次巡检仅支持开启 1 项全局检测，无法同时开启${labels.join('和')}。请选择保留哪一项。`,
    ...extra
  };
}

export function requestedAreasFromRoute(route) {
  const areas = [];
  for (const selector of route?.selectors ?? []) {
    if (Array.isArray(selector?.filters?.area)) {
      for (const area of selector.filters.area) {
        if (typeof area === 'string' && area.trim()) areas.push(area.trim());
      }
    }
  }
  return [...new Set(areas)];
}

export function contextRegionsForPoint(point, requestedAreas = []) {
  if (Array.isArray(point?.matched_regions) && point.matched_regions.length) {
    return point.matched_regions;
  }
  if (requestedAreas.length) {
    return regionsOf(point).filter(region => requestedAreas.includes(region));
  }
  return [];
}

export function pointDisplayWithRegion(point, requestedAreas = []) {
  const name = point?.name ?? '';
  if (!name) return '';
  const ctx = contextRegionsForPoint(point, requestedAreas);
  if (ctx.length && !ctx.some(region => name.includes(region))) {
    return `${name}（${ctx.join('、')}区域）`;
  }
  return name;
}

function supportedDetectionsText(catalog) {
  const defs = catalogDetectionDefs(catalog);
  const enabledPointNames = Object.values(defs)
    .filter(d => d.enabled !== false && d.scope === 'point')
    .map(d => (/检测$|报警$/u.test(d.name) ? d.name : `${d.name}检测`));
  const enabledGlobalNames = Object.values(defs)
    .filter(d => d.enabled !== false && d.scope === 'global')
    .map(d => `全程${/检测$|报警$/u.test(d.name) ? d.name : `${d.name}检测`}`);
  const summary = [...enabledPointNames, ...enabledGlobalNames].join('、') || '常规巡检';
  return `当前支持${summary}（火情检测默认全程开启）。`;
}

export function formatPointsWithRegionContext(points, requestedAreas = [], { includeCapabilities = false, defs = {} } = {}) {
  if (!points?.length) return '';
  const hasEnabledGlobal = Object.values(defs).some(d => d.enabled !== false && d.scope === 'global');
  const groups = [];
  const byKey = new Map();
  for (const point of points) {
    const ctx = contextRegionsForPoint(point, requestedAreas);
    const key = ctx.length ? `region:${ctx.join('、')}` : `point:${point.point_id ?? point.id ?? point.name}`;
    if (!byKey.has(key)) {
      const entry = { region: ctx.length ? ctx.join('、') : null, points: [] };
      byKey.set(key, entry);
      groups.push(entry);
    }
    byKey.get(key).points.push(point);
  }
  const hasAnyRegionGroup = groups.some(group => group.region);
  return groups.map(group => {
    const names = group.points.map(p => p.name);
    const caps = [...new Set(group.points.flatMap(p => capabilitiesOf(p)))];
    const capLabel = includeCapabilities
      ? (caps.length
        ? `支持${caps.map(c => defs[c]?.name ?? c).join('、')}`
        : (hasEnabledGlobal ? '仅支持全局/常规巡检' : '无点位级检测（仅常规巡检）'))
      : '';
    if (!group.region) {
      const base = names.join('、');
      return capLabel ? `${base}（${capLabel}）` : base;
    }
    const allContainRegion = group.points.every(p => p.name.includes(group.region));
    if (allContainRegion && group.points.length > 2) {
      const meta = [`${group.points.length}个点`, capLabel].filter(Boolean).join('，');
      return `${group.region}（${meta}）`;
    }
    const regionTitle = /区域$|号楼$/u.test(group.region) ? group.region : `${group.region}区域`;
    if (allContainRegion && !hasAnyRegionGroup) {
      return capLabel ? `${names.join('、')}（${capLabel}）` : names.join('、');
    }
    const inner = [names.join('、'), capLabel].filter(Boolean).join('，');
    return `${regionTitle}（${inner}）`;
  }).join('、');
}

export function localTodayIso(timeZone = 'Asia/Shanghai', now = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

export function recordClarifyPrompt(draft, keys) {
  if (!draft) return {};
  draft.clarify_counts ??= {};
  const result = {};
  for (const key of Array.isArray(keys) ? keys : [keys]) {
    if (!key) continue;
    draft.clarify_counts[key] = (draft.clarify_counts[key] ?? 0) + 1;
    result[key] = draft.clarify_counts[key];
  }
  return result;
}

export function resetClarifyPrompt(draft, keys) {
  if (!draft?.clarify_counts) return;
  for (const key of Array.isArray(keys) ? keys : [keys]) {
    if (key) delete draft.clarify_counts[key];
  }
}

export function setDefaultNotice(session, slot, text) {
  if (!session) return;
  session.draft ??= {};
  const existing = Array.isArray(session.draft.defaultNotices) ? session.draft.defaultNotices : [];
  session.draft.defaultNotices = [
    ...existing.filter(item => item.slot !== slot),
    { code: 'DEFAULT_APPLIED', slot, text }
  ];
}

export function clearDefaultNotice(session, slot) {
  if (!session?.draft?.defaultNotices?.length) return;
  session.draft.defaultNotices = session.draft.defaultNotices.filter(item => item.slot !== slot);
  if (!session.draft.defaultNotices.length) delete session.draft.defaultNotices;
}

const empty = () => ({ state: 'empty' });
const names = {
  target_device: '设备',
  skill: '技能',
  route: '路线',
  task_detections: '检测任务',
  execute_at: '执行时间',
  priority: '优先级',
  recurrence: '重复时间与有效期'
};
const filled = (value, source, turn_id) => ({ state: 'filled', value, source, filled_at: new Date().toISOString(), ...(turn_id && { turn_id }) });
const deviceValue = device => ({ id: device.id, name: device.name });

export const changeSlots = ['route', 'task_detections', 'execute_at', 'target_device', 'priority'];

const ROUTINE_TOKENS = new Set([
  'routine', 'routine_only', '常规', '常规巡检', '仅常规', '仅常规巡检', '普通巡检', '仅默认火情', '默认火情', 'none', '无'
]);

const DETECTION_SYNONYMS = {
  开关窗: 'window',
  开关窗检测: 'window',
  查窗: 'window',
  查开关窗: 'window',
  窗户: 'window',
  窗户检测: 'window',
  落叶: 'leaves',
  落叶检测: 'leaves',
  查落叶: 'leaves',
  树叶: 'leaves',
  枯叶: 'leaves',
  枯叶检测: 'leaves',
  枯叶检测A: 'leaves',
  枯叶检测a: 'leaves',
  查枯叶: 'leaves',
  车位: 'parking',
  车位检测: 'parking',
  查车位: 'parking',
  停车位: 'parking',
  火情: 'fire',
  火情检测: 'fire',
  查火情: 'fire',
  火灾: 'fire',
  明火: 'fire'
};

const withDetectionSuffix = name => (/检测$|报警$/u.test(name) ? name : `${name}检测`);

export function normalizeDetectionToken(raw, catalog) {
  if (typeof raw !== 'string') return { kind: 'unknown', raw: String(raw ?? '') };
  const trimmed = raw.trim();
  if (!trimmed) return { kind: 'empty', raw: '' };
  const lower = trimmed.toLowerCase();
  if (ROUTINE_TOKENS.has(lower) || ROUTINE_TOKENS.has(trimmed)) {
    return { kind: 'routine', raw: trimmed };
  }
  const defs = catalogDetectionDefs(catalog);
  if (Object.hasOwn(defs, lower)) return { kind: 'detection', def: defs[lower], raw: trimmed };
  const mapped = DETECTION_SYNONYMS[trimmed] ?? DETECTION_SYNONYMS[lower];
  if (mapped && Object.hasOwn(defs, mapped)) return { kind: 'detection', def: defs[mapped], raw: trimmed };
  for (const def of Object.values(defs)) {
    if (def.code === trimmed || def.name === trimmed || `${def.name}检测` === trimmed) {
      return { kind: 'detection', def, raw: trimmed };
    }
  }
  return { kind: 'unknown', raw: trimmed };
}

function extractRoutePointTokens(route) {
  const tokens = [];
  for (const selector of route?.selectors ?? []) {
    if (selector?.mode !== 'explicit') continue;
    for (const item of selector.points ?? []) {
      if (item && typeof item === 'object') {
        if (typeof item.detection === 'string' && item.detection.trim()) tokens.push(item.detection.trim());
        if (Array.isArray(item.detections)) {
          for (const d of item.detections) if (typeof d === 'string' && d.trim()) tokens.push(d.trim());
        }
      }
    }
  }
  return tokens;
}

export function parseTaskDetectionsInput(input, catalog) {
  const params = input?.params ?? {};
  if (input?.disable_fire === true || params.disable_fire === true) {
    return {
      hasInput: true,
      error: { code: 'FIRE_CANNOT_DISABLE', text: '火情检测为机器狗默认全程开启项，无法关闭。' }
    };
  }
  const hasSlotObj = Object.hasOwn(input ?? {}, 'task_detections') && input.task_detections !== undefined;
  const hasDetectionsArr = Object.hasOwn(input ?? {}, 'detections') || Object.hasOwn(params, 'detections');
  const hasGlobalArr = Object.hasOwn(input ?? {}, 'global_detections') || Object.hasOwn(params, 'global_detections');
  const hasLegacyDet = Object.hasOwn(input ?? {}, 'detection') || Object.hasOwn(params, 'detection');
  const hasPointAssignments = Object.hasOwn(input ?? {}, 'point_assignments') || Object.hasOwn(params, 'point_assignments');
  const routePointTokens = extractRoutePointTokens(input?.route);

  if (!hasSlotObj && !hasDetectionsArr && !hasGlobalArr && !hasLegacyDet && !hasPointAssignments && !routePointTokens.length) {
    return { hasInput: false };
  }

  // Explicit clear via null
  const rawDetections = Object.hasOwn(input ?? {}, 'detections') ? input.detections : params.detections;
  const rawGlobal = Object.hasOwn(input ?? {}, 'global_detections') ? input.global_detections : params.global_detections;
  const rawLegacy = Object.hasOwn(input ?? {}, 'detection') ? input.detection : params.detection;
  const rawPointAssignments = Object.hasOwn(input ?? {}, 'point_assignments') ? input.point_assignments : params.point_assignments;

  if ((hasSlotObj && input.task_detections === null)
    || (!hasSlotObj && hasDetectionsArr && rawDetections === null && !hasGlobalArr && !hasLegacyDet && !hasPointAssignments)
    || (!hasSlotObj && !hasDetectionsArr && !hasGlobalArr && !hasPointAssignments && hasLegacyDet && rawLegacy === null && !routePointTokens.length)) {
    return { hasInput: true, clear: true };
  }

  // Direct structured slot object (e.g. from draft_slot button click)
  if (hasSlotObj && input.task_detections && typeof input.task_detections === 'object' && !Array.isArray(input.task_detections)) {
    const val = input.task_detections;
    const rawTokens = [
      ...(Array.isArray(val.point_detections) ? val.point_detections : []),
      ...(Array.isArray(val.global_detections) ? val.global_detections : []),
      ...(Array.isArray(val.point_assignments) ? val.point_assignments.flatMap(item => item?.detections ?? []) : []),
      ...(val.point_plan && typeof val.point_plan === 'object' ? Object.values(val.point_plan).flat() : [])
    ];
    for (const tok of rawTokens) {
      const parsed = normalizeDetectionToken(tok, catalog);
      if (parsed.kind === 'detection' && parsed.def.enabled === false) {
        const disabledLabel = /检测$|报警$/u.test(parsed.def.name) ? parsed.def.name : `${parsed.def.name}检测`;
        return {
          hasInput: true,
          error: { code: 'UNSUPPORTED_DETECTION', detection: parsed.def.code, text: `${disabledLabel}当前机器狗暂不支持，待设备侧开放后即可使用。` }
        };
      }
      if (parsed.kind === 'unknown') {
        return {
          hasInput: true,
          error: { code: 'UNSUPPORTED_DETECTION', detection: parsed.raw, text: `暂不支持「${parsed.raw}」检测。${supportedDetectionsText(catalog)}` }
        };
      }
    }
    const pointDetections = [...new Set(Array.isArray(val.point_detections) ? val.point_detections : [])];
    const globalDetections = [...new Set(Array.isArray(val.global_detections) ? val.global_detections : [])];
    if (globalDetections.length > MAX_GLOBAL_DETECTIONS) {
      return {
        hasInput: true,
        error: globalConflictError(globalDetections, catalog, {
          pointDetections,
          ...(val.point_plan && { pointPlan: val.point_plan })
        })
      };
    }
    const hasCustomPlan = Boolean(val.point_plan && Object.keys(val.point_plan).length) || Boolean(val.point_assignments?.length);
    return {
      hasInput: true,
      value: {
        point_detections: pointDetections,
        global_detections: globalDetections,
        mode: val.mode === 'routine_only' || (!pointDetections.length && !globalDetections.length && !hasCustomPlan) ? 'routine_only' : 'explicit',
        ...(val.fire_mentioned && { fire_mentioned: true }),
        ...(val.per_point && { per_point: val.per_point }),
        ...(val.point_plan && { point_plan: val.point_plan }),
        ...(Array.isArray(val.point_assignments) && val.point_assignments.length && { point_assignments: val.point_assignments }),
        ...(val.auto_defaulted && { auto_defaulted: true })
      }
    };
  }

  // Validate legacy/array inputs
  if (hasLegacyDet && rawLegacy !== null && rawLegacy !== undefined
    && (typeof rawLegacy !== 'string' || !rawLegacy.trim() || rawLegacy.length > 100)) {
    return { hasInput: true, error: { code: 'INVALID_DETECTION', text: '请说明需要的检测项目。' } };
  }
  if (hasDetectionsArr && rawDetections !== null && rawDetections !== undefined
    && (!Array.isArray(rawDetections) || rawDetections.some(item => typeof item !== 'string' || !item.trim() || item.length > 100))) {
    return { hasInput: true, error: { code: 'INVALID_DETECTION', text: '请说明需要的检测项目。' } };
  }
  if (hasGlobalArr && rawGlobal !== null && rawGlobal !== undefined
    && (!Array.isArray(rawGlobal) || rawGlobal.some(item => typeof item !== 'string' || !item.trim() || item.length > 100))) {
    return { hasInput: true, error: { code: 'INVALID_DETECTION', text: '请说明需要的全局检测项目。' } };
  }
  if (hasPointAssignments && rawPointAssignments !== null && rawPointAssignments !== undefined
    && (!Array.isArray(rawPointAssignments) || rawPointAssignments.some(item => !item || typeof item.target !== 'string' || !item.target.trim() || !Array.isArray(item.detections) || !item.detections.length))) {
    return { hasInput: true, error: { code: 'INVALID_DETECTION', text: '请说明各点位或区域需要的检测项目。' } };
  }

  const topTokens = [];
  if (Array.isArray(rawDetections)) topTokens.push(...rawDetections);
  if (Array.isArray(rawGlobal)) topTokens.push(...rawGlobal);
  if (typeof rawLegacy === 'string' && rawLegacy.trim()) topTokens.push(rawLegacy.trim());
  if (hasSlotObj && typeof input.task_detections === 'string' && input.task_detections.trim()) {
    topTokens.push(input.task_detections.trim());
  } else if (hasSlotObj && Array.isArray(input.task_detections)) {
    topTokens.push(...input.task_detections);
  }
  const assignmentTokens = Array.isArray(rawPointAssignments)
    ? rawPointAssignments.flatMap(item => item.detections)
    : [];

  const pointSet = new Set();
  const globalSet = new Set();
  let fireMentioned = false;
  let routineMentioned = false;

  const inspectToken = (tok, fromPerPoint = false) => {
    const parsed = normalizeDetectionToken(tok, catalog);
    if (parsed.kind === 'empty') return null;
    if (parsed.kind === 'routine') {
      routineMentioned = true;
      return null;
    }
    if (parsed.kind === 'unknown') {
      return {
        code: 'UNSUPPORTED_DETECTION',
        detection: parsed.raw,
        text: `暂不支持「${parsed.raw}」检测。${supportedDetectionsText(catalog)}`
      };
    }
    const def = parsed.def;
    if (def.enabled === false) {
      const disabledLabel = /检测$|报警$/u.test(def.name) ? def.name : `${def.name}检测`;
      return {
        code: 'UNSUPPORTED_DETECTION',
        detection: def.code,
        text: `${disabledLabel}当前机器狗暂不支持，待设备侧开放后即可使用。`
      };
    }
    if (def.scope === 'always_on') {
      fireMentioned = true;
    } else if (def.scope === 'global') {
      globalSet.add(def.code);
    } else if (!fromPerPoint) {
      pointSet.add(def.code);
    }
    return null;
  };

  for (const tok of topTokens) {
    const err = inspectToken(tok, false);
    if (err) return { hasInput: true, error: err };
  }
  for (const tok of routePointTokens) {
    const err = inspectToken(tok, true);
    if (err) return { hasInput: true, error: err };
  }
  for (const tok of assignmentTokens) {
    const err = inspectToken(tok, true);
    if (err) return { hasInput: true, error: err };
  }

  if (globalSet.size > MAX_GLOBAL_DETECTIONS) {
    return {
      hasInput: true,
      error: globalConflictError([...globalSet], catalog, { pointDetections: [...pointSet] })
    };
  }

  const normalizedAssignments = Array.isArray(rawPointAssignments) && rawPointAssignments.length
    ? rawPointAssignments.map(item => ({ target: item.target.trim(), detections: [...new Set(item.detections.map(d => d.trim()))] }))
    : undefined;
  const hasPerPointOnly = !topTokens.length && (routePointTokens.length > 0 || Boolean(normalizedAssignments?.length));
  if (!pointSet.size && !globalSet.size && !fireMentioned && !routineMentioned && !hasPerPointOnly) {
    if (hasDetectionsArr && Array.isArray(rawDetections) && rawDetections.length === 0) {
      return {
        hasInput: true,
        value: { point_detections: [], global_detections: [], mode: 'routine_only' }
      };
    }
    return { hasInput: false };
  }

  return {
    hasInput: true,
    value: {
      point_detections: [...pointSet],
      global_detections: [...globalSet],
      mode: (pointSet.size || globalSet.size || hasPerPointOnly) ? 'explicit' : 'routine_only',
      ...(fireMentioned && { fire_mentioned: true }),
      ...(hasPerPointOnly && { per_point_only: true }),
      ...(normalizedAssignments && { point_assignments: normalizedAssignments })
    }
  };
}

function matchAssignmentTarget(target, locations, catalog) {
  const norm = value => String(value ?? '').trim().toLowerCase().replace(/\s+/g, '');
  const key = norm(target);
  const byId = new Map((catalog?.points ?? []).map(p => [p.point_id ?? p.id, p]));
  const exact = [];
  for (const [index, loc] of locations.entries()) {
    const cat = byId.get(loc.point_id);
    const aliases = cat?.aliases ?? [];
    if (norm(loc.point_id) === key || norm(loc.name) === key || aliases.some(a => norm(a) === key)) {
      exact.push(index);
    }
  }
  if (exact.length) return { indices: exact, isGroup: false };
  const byRegion = [];
  for (const [index, loc] of locations.entries()) {
    if (regionsOf(loc).some(r => norm(r) === key)) byRegion.push(index);
  }
  if (byRegion.length) return { indices: byRegion, isGroup: true };
  const bySubstring = [];
  for (const [index, loc] of locations.entries()) {
    if (norm(loc.name).includes(key)) bySubstring.push(index);
  }
  if (bySubstring.length) return { indices: bySubstring, isGroup: bySubstring.length > 1 };
  return { indices: [], isGroup: false };
}

export function resolveTaskDetections(draft, locations, catalog) {
  const defs = catalogDetectionDefs(catalog);
  if (draft?.disable_fire === true) {
    return { error: { code: 'FIRE_CANNOT_DISABLE', text: '火情检测为机器狗默认全程开启项，无法关闭。' } };
  }

  const requestedAreas = requestedAreasFromRoute(draft?.route);
  const pointGlobal = new Set();
  const globalSet = new Set();
  const explicitPerPointMap = new Map();
  const groupAssignments = [];
  let fireMentioned = Boolean(draft?.taskDetections?.fire_mentioned);
  let globalRequestedAtPoint = false;

  const parseAndClassify = tok => {
    const parsed = normalizeDetectionToken(tok, catalog);
    if (parsed.kind === 'empty') return { kind: 'empty' };
    if (parsed.kind === 'routine') return { kind: 'routine' };
    if (parsed.kind === 'unknown') {
      const enabledPointNames = Object.values(defs)
        .filter(d => d.enabled !== false && d.scope === 'point')
        .map(d => withDetectionSuffix(d.name));
      const enabledGlobalNames = Object.values(defs)
        .filter(d => d.enabled !== false && d.scope === 'global')
        .map(d => `全程${withDetectionSuffix(d.name)}`);
      const supportedSummary = [...enabledPointNames, ...enabledGlobalNames].join('、') || '常规巡检';
      return {
        error: {
          code: 'UNSUPPORTED_DETECTION',
          detection: parsed.raw,
          text: `暂不支持「${parsed.raw}」检测。当前支持${supportedSummary}（火情检测默认全程开启）。`
        }
      };
    }
    const def = parsed.def;
    if (def.enabled === false) {
      const disabledLabel = /检测$|报警$/u.test(def.name) ? def.name : `${def.name}检测`;
      return {
        error: {
          code: 'UNSUPPORTED_DETECTION',
          detection: def.code,
          text: `${disabledLabel}当前机器狗暂不支持，待设备侧开放后即可使用。`
        }
      };
    }
    return { kind: 'detection', def };
  };

  const processToken = (tok, pointIndex = null) => {
    const res = parseAndClassify(tok);
    if (res.error) return res.error;
    if (res.kind === 'empty') return null;
    if (res.kind === 'routine') {
      if (pointIndex !== null && !explicitPerPointMap.has(pointIndex)) {
        explicitPerPointMap.set(pointIndex, new Set());
      }
      return null;
    }
    const { def } = res;
    if (def.scope === 'always_on') {
      fireMentioned = true;
      return null;
    }
    if (def.scope === 'global') {
      globalSet.add(def.code);
      if (pointIndex !== null) globalRequestedAtPoint = true;
      return null;
    }
    if (pointIndex !== null) {
      if (!explicitPerPointMap.has(pointIndex)) explicitPerPointMap.set(pointIndex, new Set());
      explicitPerPointMap.get(pointIndex).add(def.code);
    } else {
      pointGlobal.add(def.code);
    }
    return null;
  };

  // 1. Structured taskDetections slot value
  const td = draft?.taskDetections;
  if (td && typeof td === 'object') {
    for (const tok of td.point_detections ?? []) {
      const err = processToken(tok, null);
      if (err) return { error: err };
    }
    for (const tok of td.global_detections ?? []) {
      const err = processToken(tok, null);
      if (err) return { error: err };
    }
    if (td.point_plan && typeof td.point_plan === 'object') {
      for (const [index, loc] of locations.entries()) {
        if (!Object.hasOwn(td.point_plan, loc.point_id)) continue;
        const planDets = Array.isArray(td.point_plan[loc.point_id]) ? td.point_plan[loc.point_id] : [];
        if (!explicitPerPointMap.has(index)) explicitPerPointMap.set(index, new Set());
        for (const tok of planDets) {
          const err = processToken(tok, index);
          if (err) return { error: err };
        }
      }
    }
  } else {
    // 2. Raw detections / global_detections / legacy detection on draft
    for (const tok of Array.isArray(draft?.detections) ? draft.detections : []) {
      const err = processToken(tok, null);
      if (err) return { error: err };
    }
    for (const tok of Array.isArray(draft?.global_detections) ? draft.global_detections : []) {
      const err = processToken(tok, null);
      if (err) return { error: err };
    }
    if (typeof draft?.detection === 'string' && draft.detection.trim()) {
      const err = processToken(draft.detection.trim(), null);
      if (err) return { error: err };
    }
  }

  // 3. Per-point detections on explicit route stops
  for (const [index, loc] of locations.entries()) {
    const reqList = [
      ...(Array.isArray(loc.requestedDetections) ? loc.requestedDetections : []),
      ...(typeof loc.requestedDetection === 'string' && loc.requestedDetection.trim() ? [loc.requestedDetection.trim()] : [])
    ];
    for (const tok of reqList) {
      const err = processToken(tok, index);
      if (err) return { error: err };
    }
  }

  // 4. Decoupled point_assignments (by point, region, or "其余/其他")
  const rawAssignments = td?.point_assignments ?? draft?.point_assignments ?? [];
  const restAssignments = [];
  for (const assignment of Array.isArray(rawAssignments) ? rawAssignments : []) {
    if (!assignment?.target || !Array.isArray(assignment.detections)) continue;
    if (/^(?:其余|其他|剩余|其它)/u.test(assignment.target.trim())) {
      restAssignments.push(assignment);
      continue;
    }
    const matched = matchAssignmentTarget(assignment.target, locations, catalog);
    if (!matched.indices.length) {
      return {
        error: {
          code: 'INVALID_DETECTION',
          text: `当前路线中未找到「${assignment.target}」，请说明路线中具体点位或区域的检测任务。`
        }
      };
    }
    const pointCodes = new Set();
    let hasRoutine = false;
    for (const tok of assignment.detections) {
      const res = parseAndClassify(tok);
      if (res.error) return { error: res.error };
      if (res.kind === 'routine') hasRoutine = true;
      else if (res.kind === 'detection') {
        if (res.def.scope === 'always_on') fireMentioned = true;
        else if (res.def.scope === 'global') {
          globalSet.add(res.def.code);
          if (!matched.isGroup && matched.indices.length === 1) globalRequestedAtPoint = true;
        } else {
          pointCodes.add(res.def.code);
        }
      }
    }
    if (!matched.isGroup) {
      for (const idx of matched.indices) {
        explicitPerPointMap.set(idx, new Set(pointCodes));
      }
    } else {
      groupAssignments.push({ target: assignment.target, indices: matched.indices, pointCodes: [...pointCodes], hasRoutine });
    }
  }
  if (restAssignments.length) {
    const covered = new Set([...explicitPerPointMap.keys(), ...groupAssignments.flatMap(g => g.indices)]);
    const remaining = locations.map((_, i) => i).filter(i => !covered.has(i));
    for (const assignment of restAssignments) {
      const pointCodes = new Set();
      let hasRoutine = false;
      for (const tok of assignment.detections) {
        const res = parseAndClassify(tok);
        if (res.error) return { error: res.error };
        if (res.kind === 'routine') hasRoutine = true;
        else if (res.kind === 'detection') {
          if (res.def.scope === 'always_on') fireMentioned = true;
          else if (res.def.scope === 'global') globalSet.add(res.def.code);
          else pointCodes.add(res.def.code);
        }
      }
      if (remaining.length) {
        groupAssignments.push({ target: assignment.target, indices: remaining, pointCodes: [...pointCodes], hasRoutine });
      }
    }
  }

  // 5. Capability-aware assignment & strict conflict detection
  // Rule 1: Task-level or group-level point capabilities auto-match to supporting points when >= 1 point supports them.
  // Rule 2: Intercept with POINT_DETECTION only when (a) explicitly assigned to a specific unsupported point, or
  //         (b) 0 points in the route (or target group) support a requested point-level capability.
  const mismatches = [];
  const partialSkips = new Map(); // detCode -> Set<index>
  const assignedSets = locations.map(() => new Set());
  const overriddenIndices = new Set();

  const hasEnabledGlobal = Object.values(defs).some(d => d.enabled !== false && d.scope === 'global');
  const recordMismatch = (loc, det) => {
    const caps = loc.capabilities ?? [];
    mismatches.push({
      pointId: loc.point_id,
      name: loc.name,
      displayName: pointDisplayWithRegion(loc, requestedAreas),
      regions: regionsOf(loc),
      matched_regions: loc.matched_regions,
      supportedIds: caps,
      supportedLabel: caps.map(c => defs[c]?.name ?? catalog.detections?.[c] ?? c).join('、') || (hasEnabledGlobal ? '仅支持全局检测' : '无点位级检测'),
      requestedId: det,
      requestedLabel: defs[det]?.name ?? catalog.detections?.[det] ?? det
    });
  };

  // 5a. Explicit per-point assignments (strict)
  for (const [index, detSet] of explicitPerPointMap.entries()) {
    overriddenIndices.add(index);
    const loc = locations[index];
    const caps = loc.capabilities ?? [];
    for (const det of detSet) {
      if (!caps.includes(det)) recordMismatch(loc, det);
      else assignedSets[index].add(det);
    }
  }

  // 5b. Group/region assignments
  for (const group of groupAssignments) {
    for (const idx of group.indices) overriddenIndices.add(idx);
    for (const det of group.pointCodes) {
      const supporting = group.indices.filter(idx => (locations[idx].capabilities ?? []).includes(det));
      if (!supporting.length) {
        for (const idx of group.indices) recordMismatch(locations[idx], det);
      } else {
        for (const idx of group.indices) {
          if ((locations[idx].capabilities ?? []).includes(det)) {
            assignedSets[idx].add(det);
          } else {
            if (!partialSkips.has(det)) partialSkips.set(det, new Set());
            partialSkips.get(det).add(idx);
          }
        }
      }
    }
  }

  // 5c. Task-level pointGlobal for remaining locations
  const defaultIndices = locations.map((_, i) => i).filter(i => !overriddenIndices.has(i));
  for (const det of pointGlobal) {
    const supportingInRoute = locations.filter(loc => (loc.capabilities ?? []).includes(det));
    const supportingInDefault = defaultIndices.filter(idx => (locations[idx].capabilities ?? []).includes(det));
    if (!supportingInRoute.length || (!supportingInDefault.length && defaultIndices.length)) {
      for (const idx of defaultIndices) recordMismatch(locations[idx], det);
    } else {
      for (const idx of defaultIndices) {
        if ((locations[idx].capabilities ?? []).includes(det)) {
          assignedSets[idx].add(det);
        } else {
          if (!partialSkips.has(det)) partialSkips.set(det, new Set());
          partialSkips.get(det).add(idx);
        }
      }
    }
  }

  if (mismatches.length) {
    const withSuffix = withDetectionSuffix;
    let summary;
    if (mismatches.length === 1) {
      const first = mismatches[0];
      summary = `${first.displayName}暂不支持${withSuffix(first.requestedLabel)}（该点位${first.supportedIds.length ? `仅支持${withSuffix(first.supportedLabel)}` : '不支持点位级检测，仅支持常规巡检'}）。`;
    } else {
      const uniqueReq = [...new Set(mismatches.map(item => withSuffix(item.requestedLabel)))];
      const mismatchedLocs = [];
      const seenLocs = new Set();
      for (const item of mismatches) {
        if (seenLocs.has(item.pointId)) continue;
        seenLocs.add(item.pointId);
        const loc = locations.find(l => l.point_id === item.pointId);
        if (loc) mismatchedLocs.push(loc);
      }
      const groupedText = formatPointsWithRegionContext(mismatchedLocs, requestedAreas, { includeCapabilities: false, defs });
      summary = `${groupedText}暂不支持${uniqueReq.length === 1 ? uniqueReq[0] : '指定的点位检测项'}（仅支持常规巡检）。`;
    }
    return {
      error: {
        code: 'POINT_DETECTION',
        text: summary,
        mismatches,
        candidatePoints: locations.map(item => ({
          pointId: item.point_id,
          name: item.name,
          capabilities: item.capabilities ?? [],
          skill: item.skill
        }))
      }
    };
  }

  const assignedPerPoint = assignedSets.map(set => [...set]);
  const pointPlan = Object.fromEntries(locations.map((loc, index) => [loc.point_id, assignedPerPoint[index]]));

  // 6. Build notices & labels
  const globalDetections = [...globalSet];
  if (globalDetections.length > MAX_GLOBAL_DETECTIONS) {
    return {
      error: globalConflictError(globalDetections, catalog, {
        pointDetections: [...pointGlobal],
        pointPlan
      })
    };
  }
  const notices = [];
  for (const [detCode, skippedSet] of partialSkips.entries()) {
    const skippedLocs = [...skippedSet].map(idx => locations[idx]);
    if (!skippedLocs.length) continue;
    const detName = defs[detCode]?.name ?? catalog.detections?.[detCode] ?? detCode;
    const detLabel = /检测$|报警$/u.test(detName) ? detName : `${detName}检测`;
    const skippedDesc = formatPointsWithRegionContext(skippedLocs, requestedAreas, { includeCapabilities: false, defs });
    notices.push({
      code: 'POINT_CAPABILITY_SCOPED',
      detection: detCode,
      text: `${skippedDesc}不支持${detLabel}，已按点位能力设为常规巡检（仅支持${detLabel}的点位执行${detLabel}，如需单独调整某站检测项可直接说明）。`
    });
  }
  if (globalDetections.length && (globalRequestedAtPoint || locations.length === 1)) {
    const namesText = globalDetections.map(code => withDetectionSuffix(defs[code]?.name ?? catalog.detections?.[code] ?? code)).join('、');
    notices.push({
      code: 'GLOBAL_DETECTION_SCOPE',
      text: `${namesText}为全局任务，不支持仅在单个点位执行；本次任务全程沿途都会进行${namesText}。`
    });
  }
  if (fireMentioned) {
    notices.push({
      code: 'FIRE_ALWAYS_ON',
      text: '火情检测为机器狗默认全程开启项，无需单独下发，本次巡检将自动执行。'
    });
  }
  if (Array.isArray(draft?.defaultNotices)) {
    for (const item of draft.defaultNotices) {
      if (item?.text && !notices.some(n => n.text === item.text)) {
        notices.push({ code: item.code ?? 'DEFAULT_APPLIED', text: item.text });
      }
    }
  }

  const globalDetectionLabels = [
    ...globalDetections.map(code => `${withDetectionSuffix(defs[code]?.name ?? catalog.detections?.[code] ?? code)}（全程）`),
    ...(defs.fire?.enabled !== false ? ['火情检测（默认全程开启）'] : [])
  ];

  return {
    assignedPerPoint,
    pointPlan,
    globalDetections,
    globalDetectionLabels,
    notices,
    fireMentioned
  };
}

function detectionSlotOptions(routePoints, catalog, optionFn) {
  const defs = catalogDetectionDefs(catalog);
  const supportedPointDefs = Object.values(defs)
    .filter(def => def.enabled !== false && def.scope === 'point'
      && routePoints.some(point => capabilitiesOf(point).includes(def.code)));
  const enabledGlobalDefs = Object.values(defs)
    .filter(def => def.enabled !== false && def.scope === 'global');
  const isMixedPointRoute = supportedPointDefs.some(def =>
    routePoints.some(point => !capabilitiesOf(point).includes(def.code))
  );

  // Clean linear option list that scales with any number of point/global capabilities.
  if (supportedPointDefs.length === 1 && enabledGlobalDefs.length === 1) {
    const [pt] = supportedPointDefs;
    const [gl] = enabledGlobalDefs;
    const ptSuffix = isMixedPointRoute ? '（支持点位）' : '';
    return [
      optionFn(`${withDetectionSuffix(pt.name)}${ptSuffix}`, { point_detections: [pt.code], global_detections: [], mode: 'explicit' }),
      optionFn(`${withDetectionSuffix(gl.name)}（全程）`, { point_detections: [], global_detections: [gl.code], mode: 'explicit' }),
      optionFn(`${pt.name.replace(/检测$/u, '')} + ${withDetectionSuffix(gl.name)}`, { point_detections: [pt.code], global_detections: [gl.code], mode: 'explicit' }),
      optionFn('仅常规巡检（仅默认火情）', { point_detections: [], global_detections: [], mode: 'routine_only' })
    ];
  }

  const options = [];
  if (supportedPointDefs.length > 1) {
    options.push(optionFn('按各点位能力全部执行', {
      point_detections: supportedPointDefs.map(d => d.code),
      global_detections: [],
      mode: 'explicit'
    }));
  }
  for (const pt of supportedPointDefs) {
    const ptSuffix = isMixedPointRoute ? '（支持点位）' : '';
    options.push(optionFn(`${withDetectionSuffix(pt.name)}${ptSuffix}`, { point_detections: [pt.code], global_detections: [], mode: 'explicit' }));
  }
  for (const gl of enabledGlobalDefs) {
    options.push(optionFn(`${withDetectionSuffix(gl.name)}（全程）`, { point_detections: [], global_detections: [gl.code], mode: 'explicit' }));
  }
  options.push(optionFn('仅常规巡检（仅默认火情）', { point_detections: [], global_detections: [], mode: 'routine_only' }));
  return options;
}

function defaultRouteLabel(route) {
  const count = route.pointCount ?? route.points?.length ?? 0;
  if (route.description) return count ? `${route.name}（${route.description} ${count}个点）` : `${route.name}（${route.description}）`;
  return count ? `${route.name}（${count}个点）` : route.name;
}

function defaultRouteOptions(catalog, optionFn) {
  const routes = getDefaultRoutes(catalog);
  if (routes.length > 1) {
    return routes.map(r => optionFn(defaultRouteLabel(r), {
      selectors: [{ mode: 'default_route', route_id: r.id, route_name: r.name }]
    }));
  }
  return [optionFn('默认路线', { selectors: [{ mode: 'default_route' }] })];
}

function formatTaskDetectionsValue(value, catalog) {
  if (!value) return '尚未指定';
  const defs = catalogDetectionDefs(catalog);
  const parts = [];
  for (const code of value.point_detections ?? []) parts.push(withDetectionSuffix(defs[code]?.name ?? code));
  if (!parts.length && value.point_plan && typeof value.point_plan === 'object') {
    const planCodes = [...new Set(Object.values(value.point_plan).flat())];
    for (const code of planCodes) parts.push(`${withDetectionSuffix(defs[code]?.name ?? code)}（逐点配置）`);
  }
  for (const code of value.global_detections ?? []) parts.push(`${withDetectionSuffix(defs[code]?.name ?? code)}（全程）`);
  if (!parts.length) return '仅常规巡检（默认火情检测全程开启）';
  return `${parts.join(' + ')}（火情检测默认全程开启）`;
}

export function draftValues(session) {
  const draft = session.taskDraft;
  return JSON.stringify({ slots: Object.fromEntries(Object.entries(draft?.slots ?? {}).map(([name, slot]) => {
    const value = name === 'route' ? slot.value?.materialized_points : slot.value;
    return [name, { state: slot.state, value }];
  })), count: session.draft?.count ?? 1, detection: session.draft?.detection, detections: session.draft?.detections,
  global_detections: session.draft?.global_detections });
}

export function changePrompt(session, catalog) {
  const draft = ensureTaskDraft(session, catalog);
  const slot = draft?.pending_change?.slot;
  if (!slot) return draftPrompt(session, catalog);
  const value = draft.slots[slot]?.value;
  const target = draft.slots.target_device.value?.id ?? null;
  const option = (label, selected) => ({ label, action: { type: 'draft_slot', draft_id: draft.draft_id,
    target_device: target, slot, value: selected } });
  const cancel = { label: '不改了', action: { type: 'cancel_change', draft_id: draft.draft_id } };
  const routeIds = draft.slots.route.value?.materialized_points ?? [];
  const routePoints = routeIds.map(id => catalog.points.find(point => (point.point_id ?? point.id) === id)).filter(Boolean);
  const route = routeIds.map(id => catalog.points.find(point => (point.point_id ?? point.id) === id)?.name ?? '已移除点位').join(' → ');
  const change_prompts = {
    route: { text: `当前路线：${route || '尚未指定'}。要怎么调整？你可以说：把某一站移到最前、在某站后加一站、去掉某站、把某站换成另一站，或者重新指定整条路线。`,
      options: [...defaultRouteOptions(catalog, option), option('选择区域', { editor: 'area' })] },
    task_detections: { text: `当前检测任务：${formatTaskDetectionsValue(value, catalog)}。要改成什么检测任务？`,
      options: detectionSlotOptions(routePoints, catalog, option) },
    execute_at: { text: `当前执行时间：${value === 'immediate' ? '立即执行' : value ?? '尚未指定'}。要改到什么时候？`,
      options: [option('立即执行', 'immediate'), option('指定时间', { editor: 'time' })] },
    target_device: { text: `当前目标设备：${value?.name ?? '尚未指定'}。要改成哪台设备？`,
      options: catalog.devices.map(device => option(device.name, { name: device.name })) },
    priority: { text: `当前优先级：${priorityLabel(value, draft.slots.priority.source === 'default' ? 'default' : 'user')}。要改成什么？`,
      options: [option('低', 'low'), option('普通', 'normal'), option('高', 'high')] }
  };
  const prompt = change_prompts[slot];
  return { text: prompt.text, clarification: prompt.text, slotOptions: [...prompt.options, cancel] };
}

export function materializeDraftRoute(session, catalog) {
  const slot = session.taskDraft?.slots.route;
  if (slot?.state !== 'filled' || slot.value?.materialized_points) return;
  const declared = slot.value;
  const deviceId = session.taskDraft.slots.target_device.value?.id ?? session.deviceId;
  const pending = session.pending;
  const confirmedPreview = pending?.kind === 'submit' && pending.deviceId === deviceId
    && pending.draftVersion === session.taskDraft.version ? pending.routeSnapshot?.resolved_points : undefined;
  const points = confirmedPreview ?? expandRoute(declared, catalog, deviceId,
    { scopeArea: session.draft?.routeScopeArea, bindings: session.draft?.routeBindings, warn: false }).points?.map(point => point.pointId);
  slot.value = { declared, materialized_points: points ?? [], origin: 'declared', version: 1 };
}

function newDraft(session, catalog) {
  const skill = catalog.skills?.inspection ?? inspectionSkill;
  return { draft_id: crypto.randomUUID(), conversation_id: session.id, version: session.draftVersion ?? 0,
    status: 'collecting', slots: { target_device: empty(), skill: filled('patrol', 'default'), route: empty(),
      task_detections: empty(),
      execute_at: filled(skill.defaults?.execute_at ?? 'immediate', 'default'),
      priority: filled(skill.default_priority ?? skill.defaults?.priority ?? 'normal', 'default') }, missing: [] };
}

export function refreshTaskDraft(session, catalog) {
  const draft = session.taskDraft;
  if (!draft) return;
  if (!draft.slots.task_detections) draft.slots.task_detections = empty();
  const required = (catalog.skills?.inspection ?? inspectionSkill).required_slots ?? inspectionSkill.required_slots;
  draft.missing = required.filter(name => draft.slots[name]?.state !== 'filled');
  if (draft.missing.length) draft.status = 'collecting';
  else if (draft.status !== 'awaiting_confirmation') draft.status = 'ready';
  const slots = draft.slots;
  session.draftDeviceId = slots.target_device.value?.id;
  session.draftVersion = draft.version;
  const projection = { ...session.draft };
  if (slots.route.state === 'filled') {
    projection.route = slots.route.value.declared ?? projection.route;
    projection.routeState = slots.route.value;
  } else {
    delete projection.route;
    delete projection.routeState;
  }
  if (slots.task_detections.state === 'filled') {
    const td = slots.task_detections.value;
    projection.taskDetections = td;
    projection.global_detections = [...(td.global_detections ?? [])];
    const combined = [...(td.point_detections ?? []), ...(td.global_detections ?? [])];
    if (combined.length) projection.detections = combined;
    else if (td.mode === 'routine_only') projection.detections = ['routine'];
    else delete projection.detections;
  } else {
    delete projection.taskDetections;
    delete projection.detections;
    delete projection.global_detections;
    delete projection.detection;
  }
  projection.priority = slots.priority.value;
  projection.priority_source = slots.priority.source === 'default' ? 'default' : 'user';
  const time = slots.execute_at.value;
  projection.timing = time === 'immediate' ? 'immediate' : time ? 'scheduled' : undefined;
  if (time && time !== 'immediate') projection.startAt = time;
  else delete projection.startAt;
  session.draft = projection;
}

export function ensureTaskDraft(session, catalog) {
  if (session.taskDraft) {
    if (!session.taskDraft.slots.task_detections) session.taskDraft.slots.task_detections = empty();
    materializeDraftRoute(session, catalog);
    return session.taskDraft;
  }
  if (!session.draftDeviceId && !Object.keys(session.draft ?? {}).length) return null;
  const legacy = migrateRoute(session.draft ?? {});
  const draft = newDraft(session, catalog);
  draft.draft_id = session.pending?.id ?? session.id ?? draft.draft_id;
  const device = catalog.devices.find(item => item.id === (session.draftDeviceId ?? session.deviceId));
  if (device) draft.slots.target_device = filled(deviceValue(device), session.draftDeviceId ? 'draft' : 'conversation_default');
  if (legacy.route) draft.slots.route = filled(legacy.route, 'draft');
  if (legacy.taskDetections) {
    draft.slots.task_detections = filled(legacy.taskDetections, 'draft');
  } else {
    const parsed = parseTaskDetectionsInput(legacy, catalog);
    if (parsed.hasInput && !parsed.error && !parsed.clear && parsed.value) {
      draft.slots.task_detections = filled(parsed.value, 'draft');
    }
  }
  if (legacy.priority && priorities.includes(legacy.priority)) draft.slots.priority = filled(legacy.priority, legacy.priority_source ?? 'draft');
  if (legacy.timing === 'scheduled') draft.slots.execute_at = legacy.startAt ? filled(legacy.startAt, 'draft') : empty();
  session.taskDraft = draft;
  session.draft = legacy;
  materializeDraftRoute(session, catalog);
  refreshTaskDraft(session, catalog);
  if (session.pending?.kind === 'submit' && session.pending.state === 'proposed' && !draft.missing.length) draft.status = 'awaiting_confirmation';
  return draft;
}

export function invalidateDraftCard(session) {
  if (session.pending?.state === 'proposed') session.pending.state = 'superseded';
  for (const message of session.messages ?? []) {
    const card = message.confirmation ?? message.card;
    if (card?.state === 'proposed') card.state = 'superseded';
  }
  session.locationChoice = null;
  session.pendingRouteEdit = null;
}

const DEFAULT_HINTS = {
  task_detections: '仅常规巡检（仅默认火情）',
  execute_at: '立即执行',
  target_device: '当前会话设备',
  default_route: '默认路线',
  point_region: '整个区域',
  'recurrence.startsOn': '从今天起生效',
  'recurrence.endsOn': '长期有效（直到手动取消）'
};

export function followUpHint(draft, keys) {
  const list = (Array.isArray(keys) ? keys : [keys]).filter(Boolean);
  const reached = list.filter(key => (draft?.clarify_counts?.[key] ?? 0) >= MAX_CLARIFY_PROMPTS && DEFAULT_HINTS[key]);
  if (!reached.length) return '';
  return `（如暂不指定，下次将默认按${reached.map(k => (k === 'point_region' && draft?.pending_point_region?.regionName
    ? `「${draft.pending_point_region.regionName}」整个区域`
    : DEFAULT_HINTS[k])).join('、')}处理）`;
}

export function applyFollowUpDefaults(session, catalog, { siteTimeZone = 'Asia/Shanghai', now = new Date(), missingRecurrenceFields = [] } = {}) {
  const draft = ensureTaskDraft(session, catalog);
  if (!draft) return { applied: [] };
  const counts = draft.clarify_counts ?? {};
  const applied = [];
  const fill = (slotName, value) => {
    draft.slots[slotName] = filled(value, 'default_fallback');
    draft.version = (session.draftVersion ?? draft.version ?? 0) + 1;
    session.draftVersion = draft.version;
  };

  // 1. target_device (pronoun without focus)
  if (draft.missing.includes('target_device') && draft.awaitingDevice && (counts.target_device ?? 0) >= MAX_CLARIFY_PROMPTS) {
    const dev = catalog.devices.find(item => item.id === session.deviceId) ?? catalog.devices[0];
    if (dev) {
      fill('target_device', deviceValue(dev));
      delete draft.awaitingDevice;
      resetClarifyPrompt(draft, 'target_device');
      const text = `未指定目标设备，已默认使用当前会话设备（${dev.name}），确认前可随时修改。`;
      setDefaultNotice(session, 'target_device', text);
      applied.push({ slot: 'target_device', text });
    }
  }

  // 2. default_route disambiguation
  if (draft.missing.includes('route') && draft.pending_default_route && (counts.default_route ?? 0) >= MAX_CLARIFY_PROMPTS) {
    const firstDefault = getDefaultRoutes(catalog)[0];
    if (firstDefault) {
      const declared = { selectors: [{ mode: 'default_route', route_id: firstDefault.id, route_name: firstDefault.name }] };
      const deviceId = draft.slots.target_device.value?.id ?? session.deviceId;
      const expanded = expandRoute(declared, catalog, deviceId, { warn: false });
      const points = expanded.points?.map(p => p.pointId) ?? firstDefault.points ?? [];
      fill('route', { declared, materialized_points: points, origin: 'declared', version: 1 });
      delete draft.pending_default_route;
      resetClarifyPrompt(draft, ['default_route', 'route']);
      const text = `未指定具体默认路线，已默认采用${firstDefault.name}，确认前可随时修改。`;
      setDefaultNotice(session, 'route', text);
      applied.push({ slot: 'route', text });
    }
  }

  // 2b. point_region collision disambiguation (Strategy A -> default to whole region)
  if (draft.missing.includes('route') && draft.pending_point_region?.regionRoute && (counts.point_region ?? 0) >= MAX_CLARIFY_PROMPTS) {
    const { regionRoute, regionName } = draft.pending_point_region;
    const deviceId = draft.slots.target_device.value?.id ?? session.deviceId;
    const expanded = expandRoute(regionRoute, catalog, deviceId, { warn: false });
    if (!expanded.error && expanded.points?.length) {
      fill('route', { declared: regionRoute, materialized_points: expanded.points.map(p => p.pointId), origin: 'declared', version: 1 });
      delete draft.pending_point_region;
      resetClarifyPrompt(draft, ['point_region', 'route']);
      const text = `未明确单点或区域，已默认按「${regionName}」整个区域展开全部点位，确认前可随时修改。`;
      setDefaultNotice(session, 'route', text);
      applied.push({ slot: 'route', text });
    }
  }

  // 3. task_detections
  if (draft.missing.includes('task_detections') && (counts.task_detections ?? 0) >= MAX_CLARIFY_PROMPTS) {
    fill('task_detections', { point_detections: [], global_detections: [], mode: 'routine_only', auto_defaulted: true });
    resetClarifyPrompt(draft, 'task_detections');
    const text = '未指定检测任务，已默认按仅常规巡检（仅默认火情检测）处理，确认前可随时修改。';
    setDefaultNotice(session, 'task_detections', text);
    applied.push({ slot: 'task_detections', text });
  }

  // 4. execute_at (scheduled missing specific time)
  if (draft.missing.includes('execute_at') && (counts.execute_at ?? 0) >= MAX_CLARIFY_PROMPTS) {
    fill('execute_at', 'immediate');
    resetClarifyPrompt(draft, 'execute_at');
    const text = '未指定具体预约时间，已默认改为立即执行，确认前可随时修改。';
    setDefaultNotice(session, 'execute_at', text);
    applied.push({ slot: 'execute_at', text });
  }

  // 5. recurrence.startsOn / recurrence.endsOn
  if (draft.kind === 'schedule' && session.scheduleDraft) {
    session.scheduleDraft.recurrence ??= {};
    const rec = session.scheduleDraft.recurrence;
    const tz = rec.timeZone || siteTimeZone;
    if (!rec.timeZone) rec.timeZone = tz;
    if (missingRecurrenceFields.includes('startsOn') && (counts['recurrence.startsOn'] ?? 0) >= MAX_CLARIFY_PROMPTS) {
      const today = localTodayIso(tz, now);
      rec.startsOn = today;
      resetClarifyPrompt(draft, 'recurrence.startsOn');
      const text = `未指定生效日期，已默认从今天（${today}）起生效（若今日时刻已过则从明日首次执行），确认前可随时修改。`;
      setDefaultNotice(session, 'recurrence.startsOn', text);
      applied.push({ slot: 'recurrence.startsOn', text });
    }
    if (missingRecurrenceFields.includes('endsOn') && (counts['recurrence.endsOn'] ?? 0) >= MAX_CLARIFY_PROMPTS) {
      rec.endsOn = null;
      resetClarifyPrompt(draft, 'recurrence.endsOn');
      const text = '未指定有效期，已默认长期有效（直到手动取消），确认前可随时修改。';
      setDefaultNotice(session, 'recurrence.endsOn', text);
      applied.push({ slot: 'recurrence.endsOn', text });
    }
  }

  if (applied.length) {
    refreshTaskDraft(session, catalog);
  }
  return { applied };
}

export function draftPrompt(session, catalog, { countPrompt = true } = {}) {
  const draft = ensureTaskDraft(session, catalog);
  if (draft?.pending_change) return changePrompt(session, catalog);
  if (!draft) return { text: '你是想查询信息，还是下发任务？', readonly: true, clarificationChoice: { kind: 'intent' } };
  const device = draft.slots.target_device.value;
  const slot = draft.missing[0];
  const action = (label, value) => ({ label, action: { type: 'draft_slot', draft_id: draft.draft_id,
    target_device: device?.id ?? null, slot, value } });
  const declared = draft.slots.route.value?.declared;
  const requestedAreas = requestedAreasFromRoute(declared);
  const routeIds = draft.slots.route.value?.materialized_points ?? [];
  const routePoints = routeIds.map(id => catalog.points.find(p => (p.point_id ?? p.id) === id)).filter(Boolean);
  const defs = catalogDetectionDefs(catalog);
  const supportedPointDefs = Object.values(defs)
    .filter(def => def.enabled !== false && def.scope === 'point'
      && routePoints.some(p => capabilitiesOf(p).includes(def.code)));
  const isMixedCapabilities = supportedPointDefs.some(def =>
    routePoints.some(p => !capabilitiesOf(p).includes(def.code))
  );
  const hasRegionNameMismatch = requestedAreas.length > 0 && routePoints.some(point => {
    const ctx = contextRegionsForPoint(point, requestedAreas);
    return ctx.length > 0 && !ctx.some(r => point.name.includes(r));
  });
  const routeSummary = (isMixedCapabilities || hasRegionNameMismatch)
    ? formatPointsWithRegionContext(routePoints, requestedAreas, { includeCapabilities: true, defs })
    : routePoints.map(p => p.name).join(' → ');

  const pendingPR = slot === 'route' ? draft.pending_point_region : null;
  const options = slot === 'target_device' ? catalog.devices.map(item => action(item.name, { name: item.name }))
    : slot === 'route' && pendingPR ? [
      action(`去「${pendingPR.regionName}」整个区域（${pendingPR.regionPoints?.map(p => p.name).join('、') ?? ''}${pendingPR.regionPoints?.length ? `，共 ${pendingPR.regionPoints.length} 个点` : ''}）`, pendingPR.regionRoute),
      action(`仅去「${pendingPR.singlePoint?.name ?? pendingPR.query}」单个点位（1 个点）`, pendingPR.singlePointRoute)
    ]
    : slot === 'route' ? [...defaultRouteOptions(catalog, action),
      action('选择区域', { editor: 'area' }), action('指定点位', { editor: 'points' })]
    : slot === 'task_detections' ? detectionSlotOptions(routePoints, catalog, action)
    : slot === 'execute_at' ? [action('立即执行', 'immediate'), action('指定时间', { editor: 'time' })] : [];

  const enabledGlobalDefs = Object.values(defs)
    .filter(def => def.enabled !== false && def.scope === 'global');
  const globalLimitNote = enabledGlobalDefs.length > MAX_GLOBAL_DETECTIONS
    ? '全局检测单次仅可任选 1 项，火情检测为机器狗默认全程开启项'
    : '火情检测为机器狗默认全程开启项';

  let taskDetectionsQuestion;
  if (supportedPointDefs.length && isMixedCapabilities) {
    taskDetectionsQuestion = `路线已确定：${routeSummary}。本次巡检要执行哪些检测任务？也可以直接说明不同点位分别执行哪些检测。（${globalLimitNote}）`;
  } else if (supportedPointDefs.length) {
    taskDetectionsQuestion = `路线已确定${routeSummary ? `（${routeSummary}）` : ''}，本次巡检要执行哪些检测任务？（${globalLimitNote}）`;
  } else if (hasRegionNameMismatch) {
    taskDetectionsQuestion = `路线已确定：${routeSummary}，该路线点位不支持点位级检测，本次巡检要执行哪些检测任务？（${globalLimitNote}）`;
  } else {
    taskDetectionsQuestion = `路线已确定${routeSummary ? `（${routeSummary}）` : ''}，该路线点位不支持点位级检测，本次巡检要执行哪些检测任务？（${globalLimitNote}）`;
  }

  let hint = '';
  if (countPrompt && slot) {
    const clarifyKey = slot === 'route' && pendingPR ? 'point_region'
      : slot === 'route' && draft.pending_default_route ? 'default_route'
      : slot === 'target_device' && draft.awaitingDevice ? 'target_device'
      : ['task_detections', 'execute_at'].includes(slot) ? slot
      : null;
    if (clarifyKey) {
      recordClarifyPrompt(draft, clarifyKey);
      hint = followUpHint(draft, clarifyKey);
    }
  }

  const routeQuestion = pendingPR
    ? `「${pendingPR.query}」既对应单个点位，也对应同名区域，请问是去整个区域，还是仅去单个点位？${hint}`
    : `${device?.name ? `请为${device.name}选择巡检路线。` : '请选择巡检路线。'}${hint}`;

  const questions = {
    recurrence: session.scheduleQuestion ?? '请说明重复执行时间和规则有效期。',
    target_device: `要下发给哪台设备？${hint}`,
    route: routeQuestion,
    task_detections: `${taskDetectionsQuestion}${hint}`,
    execute_at: `什么时候执行？${hint}`,
    skill: '要执行哪种技能？'
  };
  const text = slot ? questions[slot] : '请核对巡检任务。';
  return { text, ...(slot && { clarification: text }), slotOptions: options };
}

export function errorPrompt(session, errors, catalog, { prefix = '', locationChoice, scopeOptions } = {}) {
  const draft = ensureTaskDraft(session, catalog);
  const error = errors[0];
  const device = draft?.slots.target_device.value;
  const deviceId = device?.id ?? session.deviceId;
  const deviceName = device?.name ?? '当前设备';
  const lines = [errors.map(item => item.text).join(' ')];
  const routeOption = (label, value) => ({
    label,
    action: { type: 'draft_slot', draft_id: draft.draft_id, target_device: device?.id ?? null, slot: 'route', value }
  });
  const detectionOption = (label, value) => ({
    label,
    action: { type: 'draft_slot', draft_id: draft.draft_id, target_device: device?.id ?? null, slot: 'task_detections', value }
  });
  let slotOptions = [];
  if ((error?.code === 'DEFAULT_ROUTE_AMBIGUOUS' || error?.code === 'DEFAULT_ROUTE_NOT_FOUND') && draft) {
    if (error.code === 'DEFAULT_ROUTE_AMBIGUOUS') {
      draft.pending_default_route = true;
      recordClarifyPrompt(draft, 'default_route');
      const hint = followUpHint(draft, 'default_route');
      if (hint) lines[0] = `${lines[0]}${hint}`;
    }
    const routes = error.defaultRoutes ?? getDefaultRoutes(catalog);
    for (const r of routes) {
      slotOptions.push(routeOption(
        defaultRouteLabel(r),
        { selectors: [{ mode: 'default_route', route_id: r.id, route_name: r.name }] }
      ));
    }
  } else if (error?.code === 'POINT_REGION_AMBIGUOUS' && draft) {
    draft.pending_point_region = {
      query: error.query,
      regionName: error.regionName,
      regionPoints: error.regionPoints,
      singlePoint: error.singlePoint,
      regionRoute: error.regionRoute,
      singlePointRoute: error.singlePointRoute
    };
    recordClarifyPrompt(draft, 'point_region');
    const hint = followUpHint(draft, 'point_region');
    if (hint) lines[0] = `${lines[0]}${hint}`;
    if (error.regionRoute) {
      const names = (error.regionPoints ?? []).map(p => p.name).join('、');
      const count = error.regionPoints?.length ?? 0;
      slotOptions.push(routeOption(
        `去「${error.regionName}」整个区域（${names}${count ? `，共 ${count} 个点` : ''}）`,
        error.regionRoute
      ));
    }
    if (error.singlePointRoute) {
      slotOptions.push(routeOption(
        `仅去「${error.singlePoint?.name ?? error.query}」单个点位（1 个点）`,
        error.singlePointRoute
      ));
    }
  } else if (error?.code === 'POINT_DETECTION' && draft && error.mismatches?.length) {
    const { mismatches } = error;
    const [first] = mismatches;
    const defs = catalogDetectionDefs(catalog);
    const enabledGlobals = Object.values(defs).filter(d => d.enabled !== false && d.scope === 'global');
    const alternatives = Object.hasOwn(defs, first.requestedId)
      ? availablePoints(catalog.points, { deviceId }).filter(point => capabilitiesOf(point).includes(first.requestedId))
      : [];
    const reqLabel = /检测$|报警$/u.test(first.requestedLabel) ? first.requestedLabel : `${first.requestedLabel}检测`;
    const altRegions = [...new Set(alternatives.flatMap(regionsOf))].slice(0, 3);
    const altText = altRegions.length ? `（如 ${altRegions.join('、')}）` : '';
    const fallbackHint = enabledGlobals.length
      ? `${enabledGlobals.map(g => `${/检测$|报警$/u.test(g.name) ? g.name : `${g.name}检测`}（全程）`).join('、')}或仅常规巡检`
      : '仅常规巡检';
    if (mismatches.length === 1) {
      lines.push(alternatives.length
        ? `你可以改为${fallbackHint}，或者改去支持${reqLabel}的点位${altText}，也可以为${deviceName}重新选择巡检路线。`
        : `当前点位暂不支持${reqLabel}。你可以改为${fallbackHint}，也可以为${deviceName}重新选择巡检路线。`);
    } else {
      lines.push(`你可以改为${fallbackHint}，或者改去支持${reqLabel}的点位${altText}。`);
    }
    if (alternatives.length) {
      slotOptions.push(routeOption(`改去支持${first.requestedLabel}的点位`,
        { selectors: [{ mode: 'all', filters: { detection: [first.requestedId] } }] }));
    }
    for (const g of enabledGlobals) {
      const gLabel = /检测$|报警$/u.test(g.name) ? g.name : `${g.name}检测`;
      slotOptions.push(
        detectionOption(`改为${gLabel}（全程）`, { point_detections: [], global_detections: [g.code], mode: 'explicit' })
      );
    }
    slotOptions.push(
      detectionOption('改为仅常规巡检（仅默认火情）', { point_detections: [], global_detections: [], mode: 'routine_only' }),
      ...defaultRouteOptions(catalog, routeOption),
      routeOption('选择区域', { editor: 'area' })
    );
  } else if (error?.code === 'GLOBAL_DETECTION_CONFLICT' && draft) {
    const defs = catalogDetectionDefs(catalog);
    const existingTd = draft.slots.task_detections?.state === 'filled' ? draft.slots.task_detections.value : null;
    const preservedPoints = Array.isArray(error.pointDetections) && error.pointDetections.length
      ? error.pointDetections
      : (existingTd?.point_detections ?? []);
    const preservedPlan = error.pointPlan ?? existingTd?.point_plan;
    const conflictCodes = Array.isArray(error.detections) && error.detections.length
      ? error.detections
      : Object.values(defs).filter(def => def.enabled !== false && def.scope === 'global').map(def => def.code);
    for (const code of conflictCodes) {
      const name = defs[code]?.name ?? catalog.detections?.[code] ?? code;
      const label = /检测$|报警$/u.test(name) ? name : `${name}检测`;
      slotOptions.push(detectionOption(`仅保留${label}（全程）`, {
        point_detections: [...preservedPoints],
        global_detections: [code],
        mode: 'explicit',
        ...(preservedPlan && { point_plan: preservedPlan })
      }));
    }
    slotOptions.push(
      detectionOption('改为仅常规巡检（仅默认火情）', { point_detections: [], global_detections: [], mode: 'routine_only' })
    );
  } else if (error?.code === 'UNSUPPORTED_DETECTION' || error?.code === 'FIRE_CANNOT_DISABLE') {
    // Keep the direct policy error message without diluting it with unrelated prompts.
  } else if (!locationChoice && !scopeOptions?.length && draft?.missing.length) {
    const countTimeError = error?.code === 'INVALID_TIME' && draft.missing[0] === 'execute_at';
    const fallback = draftPrompt(session, catalog, { countPrompt: countTimeError });
    slotOptions = fallback.slotOptions ?? [];
    if (error?.code !== 'INVALID_ROUTE' && fallback.text && !lines[0].includes(fallback.text)) {
      lines.push(fallback.text);
    }
  }
  if (prefix) lines.push(prefix.trim());
  return {
    text: lines.join('\n'),
    clarification: lines[0],
    ...(slotOptions.length && { slotOptions })
  };
}

export function mergeTaskDraft(session, input, catalog, { focus, messageId, uiScopeArea, validateRoute } = {}) {
  const exists = session.taskDraft || session.draftDeviceId || Object.keys(session.draft ?? {}).length;
  if (exists && !input.mode) return { reply: { text: '修改当前草稿，还是新建一个任务？', fallbackReason: 'draft_mode_missing' } };
  const previous = ensureTaskDraft(session, catalog);
  let prefix = '';
  if (!previous || input.mode === 'new') {
    if (previous) {
      prefix = `已放弃上一个未完成的草稿（${previous.slots.target_device.value?.name ?? '未选设备'}巡检）。`;
      previous.status = 'superseded';
      invalidateDraftCard(session);
    }
    session.taskDraft = newDraft(session, catalog);
    session.draft = {};
    session.draftSources = {};
    session.scheduleDraft = null;
  }
  const draft = session.taskDraft;
  if (!draft.slots.task_detections) draft.slots.task_detections = empty();
  const previousDeviceId = draft.slots.target_device?.state === 'filled' ? draft.slots.target_device.value?.id ?? null : null;
  const before = draftValues(session);
  const errors = [];
  const put = (name, value, source = 'explicit') => {
    if (JSON.stringify(draft.slots[name].value) !== JSON.stringify(value) || draft.slots[name].state !== 'filled') {
      draft.slots[name] = filled(value, source, messageId);
    }
  };
  const requested = input.target_device;
  let selection;
  let source = 'explicit';
  if (requested?.ref === 'focus') {
    source = 'pronoun_focus';
    if (focus) selection = resolveDeviceScope(catalog, { scope: 'one', device_ids: [focus] }, session.deviceId, true);
    else { draft.slots.target_device = empty(); draft.awaitingDevice = true; }
  } else if (requested || input.device) {
    selection = resolveDeviceScope(catalog, input.device ?? { scope: 'one', device_ids: [requested?.name ?? requested?.id] }, session.deviceId, true);
  } else if (draft.slots.target_device.state !== 'filled' && !draft.awaitingDevice) {
    source = 'conversation_default';
    selection = resolveDeviceScope(catalog, undefined, session.deviceId, true);
  }
  if (selection?.error) errors.push({ code: 'DEVICE_NOT_FOUND', text: selection.error });
  else if (selection) {
    put('target_device', deviceValue(selection.devices[0]), source);
    delete draft.awaitingDevice;
    resetClarifyPrompt(draft, 'target_device');
    clearDefaultNotice(session, 'target_device');
  }
  if (input.skill != null) {
    if (['patrol', 'inspection', '巡检'].includes(input.skill)) put('skill', 'patrol');
    else errors.push({ code: 'UNSUPPORTED_SKILL', text: '当前可创建巡检任务，请选择巡检技能。' });
  }
  if (input.priority != null) {
    if (priorities.includes(input.priority)) put('priority', input.priority, 'user');
    else errors.push({ code: 'INVALID_PRIORITY', text: '请选择低、普通或高优先级。' });
  }
  const hasTime = Object.hasOwn(input, 'execute_at') || Object.hasOwn(input, 'timing') || Object.hasOwn(input, 'startAt');
  if (hasTime) {
    const time = input.execute_at ?? (input.timing === 'immediate' ? 'immediate' : input.startAt);
    if (time === 'immediate') {
      put('execute_at', time);
      resetClarifyPrompt(draft, 'execute_at');
      clearDefaultNotice(session, 'execute_at');
    } else if (typeof time === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(time) && new Date(time) > new Date()) {
      put('execute_at', time);
      resetClarifyPrompt(draft, 'execute_at');
      clearDefaultNotice(session, 'execute_at');
    } else {
      if (input.timing === 'scheduled' && !time) draft.slots.execute_at = empty();
      errors.push({ code: 'INVALID_TIME', text: '请指定带时区的未来开始时间。' });
    }
  }
  const params = input.params ?? {};
  const count = input.count ?? params.count;
  if (count != null) {
    if (Number.isSafeInteger(count) && count >= 1 && count <= 20) session.draft.count = count;
    else errors.push({ code: 'INVALID_COUNT', text: '巡检次数需为 1 到 20 的整数。' });
  }

  const parsedDetections = parseTaskDetectionsInput(input, catalog);
  if (parsedDetections.error) {
    errors.push(parsedDetections.error);
  }

  const routeUpdate = Object.hasOwn(input, 'route') || Object.hasOwn(input, 'points') || input.routeState?.origin === 'edited';
  const hadRoute = draft.slots.route.state === 'filled';
  const replacingRoute = routeUpdate && hadRoute && input.routeState?.origin !== 'edited';
  const existingTaskDetections = draft.slots.task_detections.state === 'filled' ? draft.slots.task_detections.value : undefined;

  const mergeIncrementalDetections = nextVal => {
    if (!nextVal) return nextVal;
    // Incremental point_assignments on an existing draft preserves prior global_detections & point_plan for untouched points.
    if (nextVal.point_assignments?.length && !nextVal.point_detections?.length && !replacingRoute && existingTaskDetections) {
      return {
        ...nextVal,
        point_detections: [...(existingTaskDetections.point_detections ?? [])],
        global_detections: [...new Set([...(existingTaskDetections.global_detections ?? []), ...(nextVal.global_detections ?? [])])],
        ...(existingTaskDetections.point_plan && { point_plan: { ...existingTaskDetections.point_plan } })
      };
    }
    return nextVal;
  };

  const materializeDetectionSlot = (val, checked) => {
    if (!val) return val;
    const isPerPointCustomized = Boolean(val.per_point_only || val.point_assignments?.length || val.point_plan);
    if (!isPerPointCustomized || !checked?.pointPlan) return val;
    const { point_assignments: _raw, ...rest } = val;
    const planHasAny = Object.values(checked.pointPlan).some(list => list.length > 0);
    const globals = checked.globalDetections ?? rest.global_detections ?? [];
    return {
      ...rest,
      point_detections: [],
      global_detections: globals,
      point_plan: checked.pointPlan,
      mode: (planHasAny || globals.length) ? 'explicit' : 'routine_only'
    };
  };

  const effectiveTaskDetections = parsedDetections.hasInput && !parsedDetections.error
    ? (parsedDetections.clear ? undefined : mergeIncrementalDetections(parsedDetections.value))
    : replacingRoute ? undefined : existingTaskDetections;

  let routeFailure;
  if (routeUpdate && (!parsedDetections.error || parsedDetections.error.code === 'GLOBAL_DETECTION_CONFLICT')) {
    const change = migrateRoute(input);
    const candidate = {
      ...session.draft,
      ...change,
      taskDetections: parsedDetections.error ? undefined : effectiveTaskDetections,
      detection: undefined,
      detections: undefined,
      global_detections: undefined,
      point_assignments: undefined,
      route: change.route,
      routeState: input.routeState,
      routeBindings: change.routeBindings,
      routeScopeArea: uiScopeArea ?? change.routeScopeArea,
      timing: 'immediate',
      recurrence: undefined
    };
    const checked = validateRoute?.(candidate, draft.slots.target_device.value?.id ?? session.deviceId);
    if (!change.route || checked?.routeError) {
      routeFailure = checked;
      errors.push(checked?.routeError ? { ...checked.routeError, text: checked.text } : { code: 'INVALID_ROUTE', text: '请选择默认路线，或指定巡检范围和点位。' });
      const errCode = checked?.routeError?.code;
      if (errCode === 'DEFAULT_ROUTE_AMBIGUOUS') {
        draft.pending_default_route = true;
      } else if (errCode === 'POINT_REGION_AMBIGUOUS') {
        const re = checked.routeError;
        draft.pending_point_region = {
          query: re.query,
          regionName: re.regionName,
          regionPoints: re.regionPoints,
          singlePoint: re.singlePoint,
          regionRoute: re.regionRoute,
          singlePointRoute: re.singlePointRoute
        };
      }
      // Preserve valid task_detections when route needs disambiguation (DEFAULT_ROUTE_AMBIGUOUS / POINT_REGION_AMBIGUOUS)
      if (parsedDetections.hasInput && !parsedDetections.clear && parsedDetections.value
        && ['DEFAULT_ROUTE_AMBIGUOUS', 'POINT_REGION_AMBIGUOUS'].includes(errCode)) {
        put('task_detections', parsedDetections.value);
        resetClarifyPrompt(draft, 'task_detections');
        clearDefaultNotice(session, 'task_detections');
      }
      // Preserve valid expanded route when only detection capability mismatched (POINT_DETECTION),
      // so follow-up turns like "那就做落叶检测" reuse the saved route instead of forcing re-entry.
      if (errCode === 'POINT_DETECTION' && Array.isArray(checked?.expandedPoints) && checked.expandedPoints.length) {
        const last = draft.slots.route.value;
        const materialized = checked.expandedPoints;
        const unchangedPoints = JSON.stringify(last?.materialized_points) === JSON.stringify(materialized);
        if (!unchangedPoints) {
          put('route', input.routeState ?? {
            declared: change.route,
            materialized_points: materialized,
            origin: 'declared',
            version: (last?.version ?? 0) + 1,
            ...(last && { previous_points: last.materialized_points })
          });
        }
        delete draft.pending_default_route;
        delete draft.pending_point_region;
        resetClarifyPrompt(draft, ['route', 'default_route', 'point_region']);
        clearDefaultNotice(session, 'route');
        if (!unchangedPoints && replacingRoute) {
          draft.slots.task_detections = empty();
          resetClarifyPrompt(draft, 'task_detections');
          clearDefaultNotice(session, 'task_detections');
        }
        session.draft.routeBindings = checked?.candidateDraft?.routeBindings ?? change.routeBindings;
        session.draft.routeScopeArea = candidate.routeScopeArea;
        delete session.draft.invalidRoute;
      }
    } else {
      const last = draft.slots.route.value;
      const materialized = checked?.command?.points.map(point => point.pointId)
        ?? expandRoute(routeForExecution(candidate, catalog).route, catalog, draft.slots.target_device.value?.id ?? session.deviceId,
          { bindings: candidate.routeBindings, scopeArea: candidate.routeScopeArea, warn: false }).points?.map(point => point.pointId);
      const unchangedPoints = JSON.stringify(last?.materialized_points) === JSON.stringify(materialized);
      if (!unchangedPoints) {
        put('route', input.routeState ?? { declared: change.route, materialized_points: materialized ?? [],
          origin: 'declared', version: (last?.version ?? 0) + 1, ...(last && { previous_points: last.materialized_points }) });
      }
      delete draft.pending_default_route;
      delete draft.pending_point_region;
      resetClarifyPrompt(draft, ['route', 'default_route', 'point_region']);
      clearDefaultNotice(session, 'route');
      if (!parsedDetections.error && effectiveTaskDetections) {
        put('task_detections', materializeDetectionSlot(effectiveTaskDetections, checked));
        if (parsedDetections.hasInput) {
          resetClarifyPrompt(draft, 'task_detections');
          clearDefaultNotice(session, 'task_detections');
        }
      } else if (!parsedDetections.error && !parsedDetections.clear
        && change.route?.selectors?.length === 1 && change.route.selectors[0]?.mode === 'default_route'
        && Array.isArray(materialized) && materialized.length > 0) {
        // Default route without an explicit detection filter runs each stop's own configured point capability.
        const pointById = new Map(catalog.points.map(point => [point.point_id ?? point.id, point]));
        const routeCaps = [...new Set(materialized.flatMap(id => capabilitiesOf(pointById.get(id))))];
        put('task_detections', routeCaps.length
          ? { point_detections: routeCaps, global_detections: [], mode: 'explicit' }
          : { point_detections: [], global_detections: [], mode: 'routine_only' }, 'default');
        resetClarifyPrompt(draft, 'task_detections');
        clearDefaultNotice(session, 'task_detections');
      } else if ((!unchangedPoints && replacingRoute) || parsedDetections.clear) {
        draft.slots.task_detections = empty();
        resetClarifyPrompt(draft, 'task_detections');
        clearDefaultNotice(session, 'task_detections');
      }
      session.draft.routeBindings = checked?.draft?.routeBindings ?? change.routeBindings;
      session.draft.routeScopeArea = candidate.routeScopeArea;
      delete session.draft.invalidRoute;
    }
  } else if (parsedDetections.hasInput && !parsedDetections.error) {
    if (parsedDetections.clear) {
      draft.slots.task_detections = empty();
      resetClarifyPrompt(draft, 'task_detections');
      clearDefaultNotice(session, 'task_detections');
    } else if (hadRoute && validateRoute) {
      const nextDetections = mergeIncrementalDetections(parsedDetections.value);
      const checked = validateRoute({
        ...session.draft,
        route: draft.slots.route.value.declared,
        routeState: draft.slots.route.value,
        taskDetections: nextDetections,
        detection: undefined,
        detections: undefined,
        global_detections: undefined,
        point_assignments: undefined,
        timing: 'immediate'
      }, draft.slots.target_device.value?.id ?? session.deviceId);
      if (checked?.routeError) {
        routeFailure = checked;
        errors.push({ ...checked.routeError, text: checked.text });
      } else {
        put('task_detections', materializeDetectionSlot(nextDetections, checked));
        resetClarifyPrompt(draft, 'task_detections');
        clearDefaultNotice(session, 'task_detections');
      }
    } else {
      put('task_detections', parsedDetections.value);
      resetClarifyPrompt(draft, 'task_detections');
      clearDefaultNotice(session, 'task_detections');
    }
  }

  if (!routeUpdate && draft.slots.route.state === 'filled' && selection && !selection.error && validateRoute) {
    const checked = validateRoute({ ...session.draft, route: draft.slots.route.value.declared,
      routeState: draft.slots.route.value, timing: 'immediate' }, draft.slots.target_device.value?.id);
    if (checked?.routeError) {
      draft.slots.route = empty();
      errors.push({ ...checked.routeError, text: checked.text });
    }
  }
  const changed = before !== draftValues(session) || !previous || input.mode === 'new';
  if (changed) {
    invalidateDraftCard(session);
    draft.version = (session.draftVersion ?? 0) + 1;
    draft.status = 'collecting';
  }
  refreshTaskDraft(session, catalog);
  const pendingSlot = draft.pending_change?.slot;
  const supplied = {
    route: routeUpdate,
    task_detections: parsedDetections.hasInput,
    execute_at: hasTime,
    target_device: Boolean(requested || input.device),
    priority: input.priority != null
  };
  const invalid = {
    route: Boolean(routeFailure) || errors.some(error => error.code === 'INVALID_ROUTE'),
    task_detections: Boolean(parsedDetections.error) || errors.some(error => ['POINT_DETECTION', 'UNSUPPORTED_DETECTION', 'GLOBAL_DETECTION_CONFLICT', 'FIRE_CANNOT_DISABLE', 'INVALID_DETECTION'].includes(error.code)),
    execute_at: errors.some(error => error.code === 'INVALID_TIME'),
    target_device: errors.some(error => error.code === 'DEVICE_NOT_FOUND'),
    priority: errors.some(error => error.code === 'INVALID_PRIORITY')
  };
  if (pendingSlot && supplied[pendingSlot] && !invalid[pendingSlot]) delete draft.pending_change;
  if (input.cancel_change) delete draft.pending_change;
  if (input.change_request) draft.pending_change = { slot: input.change_request.slot,
    since_turn: messageId ?? '', requested_at: new Date().toISOString() };
  const sourceFields = { route: 'route', task_detections: 'task_detections', execute_at: 'timing', priority: 'priority' };
  for (const [slot, field] of Object.entries(sourceFields)) {
    const turn = draft.slots[slot]?.turn_id;
    if (turn) session.draftSources = { ...session.draftSources, [field]: turn };
  }
  if (messageId) for (const field of ['count', 'detection', 'detections', 'global_detections']) {
    if (Object.hasOwn(input, field)) session.draftSources = { ...session.draftSources, [field]: messageId };
  }
  const nextDevice = selection?.devices?.[0];
  if (changed && previous && input.mode !== 'new' && source !== 'conversation_default' && nextDevice && nextDevice.id !== previousDeviceId) {
    prefix = `已改为${nextDevice.name}。`;
  }
  return { draft, errors, prefix, routeFailure, changed };
}

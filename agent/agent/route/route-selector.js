import { availablePoints, capabilitiesOf, locationOptions, regionsOf, resolveLocation } from '../semantic/location-resolver.js';
import {
  explicitPointDetection,
  explicitPointDetections,
  explicitPointName,
  pointLabel,
  validFilters,
  validRoute
} from '../../llm/output-validator.js';

export { explicitPointDetection, explicitPointDetections, explicitPointName, pointLabel, validFilters, validRoute };

const idOf = point => point.point_id ?? point.id;
const regionDisplay = point => regionsOf(point).join('、') || point.region || point.area || '';
const notice = (code, text) => ({ code, text: pointLabel(text) });
const problem = (code, text, extra) => ({ ...notice(code, text), ...extra });
const REGION_SUFFIX_RE = /(?:区域|片区|周边|那一片|那一带|那块|那面|那边|一带|全部|处)$/u;
const POINT_SUFFIX_RE = /(?:号点|点位|这个点|那个点|单点)$/u;

function buildPointRegionOptions(route, selectorIndex, pointIndex, regionName, singlePointId) {
  const selectors = route.selectors ?? [];
  const target = selectors[selectorIndex];
  const points = target?.points ?? [];
  const item = points[pointIndex];

  // Option 1: expand the colliding item as a region selector while preserving surrounding items in order.
  const regionSelectors = [];
  for (const [idx, sel] of selectors.entries()) {
    if (idx !== selectorIndex) {
      regionSelectors.push(sel);
      continue;
    }
    const before = points.slice(0, pointIndex);
    const after = points.slice(pointIndex + 1);
    if (before.length) regionSelectors.push({ ...sel, points: before });
    regionSelectors.push({ mode: 'all', filters: { area: [regionName] } });
    if (after.length) regionSelectors.push({ ...sel, points: after });
  }
  const regionRoute = {
    selectors: regionSelectors,
    ...(Array.isArray(route.exclude) && route.exclude.length ? { exclude: [...route.exclude] } : {})
  };

  // Option 2: replace the colliding item with the unambiguous single point ID.
  const replacedItem = typeof item === 'string' ? singlePointId : { ...item, point: singlePointId };
  const singlePointRoute = {
    selectors: selectors.map((sel, idx) => (idx === selectorIndex
      ? { ...sel, points: points.map((pt, pos) => (pos === pointIndex ? replacedItem : pt)) }
      : sel)),
    ...(Array.isArray(route.exclude) && route.exclude.length ? { exclude: [...route.exclude] } : {})
  };
  return { regionRoute, singlePointRoute };
}

export function catalogDetectionDefs(catalog) {
  if (catalog?.detectionCatalog && typeof catalog.detectionCatalog === 'object') {
    return catalog.detectionCatalog;
  }
  return Object.fromEntries(Object.entries(catalog?.detections ?? {}).map(([code, name]) => [
    code,
    { code, name, scope: code === 'leaves' ? 'global' : code === 'fire' ? 'always_on' : 'point', enabled: true, defaultOn: code === 'fire' }
  ]));
}

export function getDefaultRoutes(catalog) {
  if (Array.isArray(catalog?.defaultRoutes) && catalog.defaultRoutes.length) {
    return catalog.defaultRoutes;
  }
  if (Array.isArray(catalog?.defaultRoute) && catalog.defaultRoute.length) {
    return [{ id: 'default', name: '默认路线', aliases: [], points: catalog.defaultRoute }];
  }
  return [];
}

export function resolveDefaultRoute(selector, catalog) {
  const routes = getDefaultRoutes(catalog);
  if (!routes.length) return { route: { id: 'default', name: '默认路线', aliases: [], points: [] } };
  const ref = String(selector?.route_id ?? selector?.route_name ?? '').trim();
  if (!ref) {
    if (routes.length === 1) return { route: routes[0] };
    return { ambiguous: true, routes };
  }
  const norm = value => String(value ?? '').trim().toLowerCase().replace(/\s+/g, '');
  const target = norm(ref);
  const matched = routes.find(route =>
    norm(route.id) === target
    || norm(route.name) === target
    || (route.aliases ?? []).some(alias => norm(alias) === target)
  );
  if (matched) return { route: matched };
  return { notFound: true, ref, routes };
}

export function checkDeclaredRoute(explicit, excluded, selected) {
  if (explicit.some(id => excluded.has(id))) return 'ROUTE_SELF_CONTRADICTION';
  if (selected && explicit.some(id => !selected.has(id))) return 'ROUTE_INCONSISTENT';
  return null;
}

export function routeForExecution(draft, catalog) {
  if (draft.routeState?.origin !== 'edited') return { route: draft.route, bindings: draft.routeBindings };
  const saved = new Map(Object.values(draft.routeBindings ?? {}).filter(binding => binding.id).map(binding => [binding.id, binding]));
  const points = new Map(catalog.points.map(point => [idOf(point), point]));
  const fixed = draft.routeState.materialized_points;
  return {
    route: { selectors: [{ mode: 'explicit', order: 'as_given', points: fixed.map(id => points.get(id)?.name ?? saved.get(id)?.name ?? id) }] },
    bindings: Object.fromEntries(fixed.map((id, index) => [`0:${index}`, { ...saved.get(id), id }]))
  };
}

// Legacy drafts and schedule versions are read without changing their stored history.
export function migrateRoute(draft) {
  if (draft.route?.selectors) return draft;
  const { route, area, points, selector, exclude, ...rest } = draft;
  const oldSelector = route?.selector ?? selector;
  if (oldSelector) {
    const converted = { selectors: [oldSelector], exclude: route?.exclude ?? exclude ?? [] };
    return validRoute(converted) ? { ...rest, route: converted } : { ...rest, invalidRoute: true };
  }
  if (route === 'default') return { ...rest, route: { selectors: [{ mode: 'default_route',
    ...(area && { filters: { area: [area] } }) }] } };
  // Failed legacy area expansion stored the default IDs as if they had been explicitly chosen.
  if (area && Array.isArray(points) && points.some(point => point?.pointId && point.pointId === point.point && !point.sourceQuery)) {
    return { ...rest, invalidRoute: true };
  }
  if (Array.isArray(points) && points.length && points.every(point => typeof point?.point === 'string' && point.point.trim())) {
    return { ...rest, route: { selectors: [{ mode: 'explicit', order: 'as_given', points: points.map(p => p.sourceQuery ?? p.point) }] },
      routeBindings: Object.fromEntries(points.flatMap((p, i) => p.pointId || p.detection || p.detections ? [[`0:${i}`,
        { id: p.pointId, match: p.matchBy, ...(p.detection && { detection: p.detection }), ...(p.detections && { detections: p.detections }) }]] : [])),
      routeScopeArea: area };
  }
  return { ...rest, ...(route || points ? { invalidRoute: true } : {}) };
}

export function validateFilters(catalog, filters = {}, allowRemovedAreas = false) {
  const areas = [...new Set(catalog.points.flatMap(regionsOf))];
  const defs = catalogDetectionDefs(catalog);
  const lookup = new Map();
  for (const def of Object.values(defs)) {
    lookup.set(def.code, def);
    if (def.name) {
      lookup.set(def.name, def);
      lookup.set(`${def.name}检测`, def);
    }
  }
  for (const area of filters.area ?? []) {
    if (!allowRemovedAreas && !areas.includes(area)) {
      return { error: problem('UNKNOWN_FILTER_VALUE',
        `没有找到区域「${area}」。${areas.length ? `可选区域：${areas.join('、')}。` : ''}`) };
    }
  }
  const enabledNames = Object.values(defs).filter(d => d.enabled !== false).map(d => d.name);
  const normalizedDetections = [];
  for (const value of filters.detection ?? []) {
    const def = lookup.get(value);
    if (!def) {
      return { error: problem('UNKNOWN_FILTER_VALUE',
        `没有找到检测类型「${value}」。可选检测类型：${enabledNames.join('、')}。`) };
    }
    if (def.enabled === false) {
      return { error: problem('UNSUPPORTED_DETECTION',
        `${def.name}检测当前机器狗暂不支持，待设备侧开放后即可使用。`, { detection: def.code }) };
    }
    normalizedDetections.push(def.code);
  }
  return { filters: { area: filters.area, detection: filters.detection ? normalizedDetections : undefined } };
}

export function filterPoints(catalog, deviceId, filters = {}) {
  const defs = catalogDetectionDefs(catalog);
  return availablePoints(catalog.points, { deviceId }).filter(point => {
    const areaOk = !filters.area?.length || regionsOf(point).some(region => filters.area.includes(region));
    if (!areaOk) return false;
    if (!filters.detection?.length) return true;
    const caps = capabilitiesOf(point);
    return filters.detection.some(code => {
      const def = defs[code];
      if (def && def.enabled !== false && (def.scope === 'global' || def.scope === 'always_on')) return true;
      return caps.includes(code);
    });
  });
}

function selectorSummary(selector, catalog) {
  if (selector.mode === 'explicit') return '指定点位';
  const { area, detection } = selector.filters ?? {};
  const range = (area ?? []).join('、');
  const defs = catalogDetectionDefs(catalog);
  const skills = (detection ?? []).map(value => defs[value]?.name ?? catalog.detections?.[value] ?? value).join('、');
  if (selector.mode === 'default_route') {
    const resolved = resolveDefaultRoute(selector, catalog);
    const routeName = resolved.route?.name ?? selector.route_name ?? '默认路线';
    return [range, skills, routeName].filter(Boolean).join(' · ');
  }
  return skills ? `${range}${skills}点位` : `${range}全部点位`;
}

export function expandRoute(route, catalog, deviceId, { scopeArea, bindings = {}, dynamic = false,
  resolve = (query, scope) => resolveLocation(query, catalog.points, scope), warn = true } = {}) {
  if (!validRoute(route)) return { error: problem('INVALID_ROUTE', '请重新说明要巡检的点位或范围。') };
  const filters = route.selectors.map(selector => selector.mode === 'explicit' ? {} : validateFilters(catalog, selector.filters, dynamic));
  const invalid = filters.find(item => item.error);
  if (invalid && !dynamic) return invalid;
  // Removed area values in recurring rules simply cease matching any point.
  const defs = catalogDetectionDefs(catalog);
  const byId = new Map(catalog.points.map(point => [idOf(point), point]));
  const configOrder = new Map(catalog.points.map((point, index) => [idOf(point), index]));
  const device = catalog.devices.find(item => item.id === deviceId)?.name ?? '当前设备';
  const notices = [], groups = [], entries = [], bound = { ...bindings };

  function named(query, key, area, exclusion = false, requestedDetection, requestedDetections) {
    const saved = bound[key];
    const result = saved?.id ? null : resolve(query, { scope_area: area, includeUnavailable: true, thresholds: catalog.locationThresholds });
    if (result && result.status !== 'resolved') {
      const candidates = result.candidates;
      const names = candidates.map(point => `${point.name}（${point.region}）`).join('、');
      if (result.status === 'out_of_scope') return { error: problem('POINT_OUT_OF_SCOPE',
        `「${query}」不在当前限定的${area}，范围外匹配到${names}。你可以取消区域限制，或切换到对应区域。`,
        { scopeOptions: [...new Set(candidates.flatMap(p => p.regions?.length ? p.regions : [p.region].filter(Boolean)))] }) };
      const ambiguous = result.status === 'ambiguous';
      const label = ambiguous ? `「${query}」对应多个点位，请选择` : `没有找到点位或区域「${query}」`;
      const options = ambiguous ? candidates : locationOptions(catalog.points, { deviceId, region: area }, { query, matches: candidates });
      if ((requestedDetection || requestedDetections?.length) && !saved?.detection && !saved?.detections) {
        bound[key] = { ...saved, ...(requestedDetection && { detection: requestedDetection }), ...(requestedDetections?.length && { detections: requestedDetections }) };
      }
      return { error: problem(ambiguous ? 'POINT_AMBIGUOUS' : 'POINT_NOT_FOUND',
        `${label}${options.length ? `。你可以选择：${options.map(p => `${p.name}（${p.region}）`).join('、')}` : ''}。`,
        { choice: { key, query: pointLabel(query), candidates: options.map(p => ({ ...p, name: pointLabel(p.name), region: pointLabel(p.region) })) } }) };
    }
    const match = result?.candidates[0];
    const id = saved?.id ?? match.point_id;
    const detection = requestedDetection ?? saved?.detection;
    const detections = requestedDetections?.length ? requestedDetections : saved?.detections;
    bound[key] = { ...saved, id, match: saved?.match ?? match?.match_by, name: byId.get(id)?.name ?? saved?.name,
      ...(detection && { detection }), ...(detections?.length && { detections }) };
    if (exclusion) return { id };
    return { id, key, query: pointLabel(query), match: bound[key].match, previousName: bound[key].name, detection, detections };
  }

  const allRegions = [...new Set(catalog.points.flatMap(regionsOf))];
  const exactPointMatches = raw => catalog.points.filter(point =>
    raw === idOf(point) || raw === point.number || raw === point.name || (point.aliases ?? []).includes(raw)
  );
  const expandRegionEntries = (regionName, requestedDetection, requestedDetections) =>
    availablePoints(catalog.points, { deviceId, region: regionName }).map(point => ({
      id: idOf(point),
      requestedAreas: [regionName],
      ...(requestedDetection && { detection: requestedDetection }),
      ...(requestedDetections?.length && { detections: requestedDetections })
    }));

  function resolveExplicitItem(query, key, selectorIndex, pointIndex, area, requestedDetection, requestedDetections) {
    if (bound[key]?.id) {
      const single = named(query, key, area, false, requestedDetection, requestedDetections);
      return single.error ? single : { entries: [single] };
    }
    const raw = String(query ?? '').trim();

    // Layer 1a: Explicit region suffix (e.g. "东门区域", "喷泉处", "篮球场周边")
    if (REGION_SUFFIX_RE.test(raw)) {
      const stripped = raw.replace(REGION_SUFFIX_RE, '').trim();
      if (allRegions.includes(stripped)) {
        const regionEntries = expandRegionEntries(stripped, requestedDetection, requestedDetections);
        if (regionEntries.length) return { entries: regionEntries };
        return { error: problem('EMPTY_SELECTION', `「${pointLabel(raw)}」目前没有可用点位。`) };
      }
    }

    // Layer 1b: Explicit point ID/number or explicit point suffix (e.g. "4-3", "4-3号点", "东门点位")
    if (catalog.points.some(point => raw === idOf(point) || raw === point.number)) {
      const single = named(raw, key, area, false, requestedDetection, requestedDetections);
      return single.error ? single : { entries: [single] };
    }
    if (POINT_SUFFIX_RE.test(raw)) {
      const directMatches = exactPointMatches(raw);
      if (directMatches.length === 1) {
        const single = named(idOf(directMatches[0]), key, area, false, requestedDetection, requestedDetections);
        return single.error ? single : { entries: [single] };
      }
      const stripped = raw.replace(POINT_SUFFIX_RE, '').trim();
      const strippedMatches = exactPointMatches(stripped);
      if (strippedMatches.length === 1) {
        const single = named(idOf(strippedMatches[0]), key, area, false, requestedDetection, requestedDetections);
        return single.error ? single : { entries: [single] };
      }
    }

    // Layer 2: Bare query -> exact point vs exact region check (Strategy A for multi-point region collisions)
    const exactPts = exactPointMatches(raw);
    const isExactRegion = allRegions.includes(raw);
    const regionPts = isExactRegion ? availablePoints(catalog.points, { deviceId, region: raw }) : [];

    if (exactPts.length === 1 && isExactRegion && regionPts.length >= 2 && !dynamic) {
      const { regionRoute, singlePointRoute } = buildPointRegionOptions(route, selectorIndex, pointIndex, raw, idOf(exactPts[0]));
      return {
        error: problem(
          'POINT_REGION_AMBIGUOUS',
          `「${pointLabel(raw)}」既对应单个点位，也对应包含 ${regionPts.length} 个点的同名区域（${regionPts.map(p => pointLabel(p.name)).join('、')}），请问是去整个区域，还是仅去单个点位？`,
          {
            selectorIndex,
            pointIndex,
            query: pointLabel(raw),
            regionName: raw,
            regionPoints: regionPts.map(p => ({ point_id: idOf(p), name: pointLabel(p.name) })),
            singlePoint: { point_id: idOf(exactPts[0]), name: pointLabel(exactPts[0].name) },
            regionRoute,
            singlePointRoute
          }
        )
      };
    }

    if (exactPts.length === 1) {
      const single = named(raw, key, area, false, requestedDetection, requestedDetections);
      return single.error ? single : { entries: [single] };
    }

    if (isExactRegion) {
      const regionEntries = expandRegionEntries(raw, requestedDetection, requestedDetections);
      if (regionEntries.length) return { entries: regionEntries };
      return { error: problem('EMPTY_SELECTION', `「${pointLabel(raw)}」目前没有可用点位。`) };
    }

    // Layer 3: Fallback to fuzzy / semantic single-point resolution
    const single = named(raw, key, area, false, requestedDetection, requestedDetections);
    return single.error ? single : { entries: [single] };
  }

  for (const [index, selector] of route.selectors.entries()) {
    const summary = pointLabel(selectorSummary(selector, catalog));
    let selected = [];
    if (selector.mode === 'explicit') {
      if (warn && Object.hasOwn(selector, 'filters')) console.warn('Ignoring filters on explicit route selector', index);
      for (const [position, item] of selector.points.entries()) {
        const reqDetections = typeof explicitPointDetections === 'function' ? explicitPointDetections(item) : undefined;
        const resolvedItem = resolveExplicitItem(
          explicitPointName(item), `${index}:${position}`, index, position, scopeArea,
          explicitPointDetection(item), reqDetections
        );
        if (resolvedItem.error) return { error: resolvedItem.error, bindings: bound };
        selected.push(...resolvedItem.entries);
      }
      if (selector.order !== 'as_given') selected.sort((a, b) => (configOrder.get(a.id) ?? Infinity) - (configOrder.get(b.id) ?? Infinity));
    } else if (selector.mode === 'default_route') {
      const resolved = resolveDefaultRoute(selector, catalog);
      if (resolved.ambiguous) {
        if (!dynamic) {
          const list = resolved.routes.map(r => `${r.name}（${r.points.length}个点）`).join('、');
          return {
            error: problem('DEFAULT_ROUTE_AMBIGUOUS', `当前有 ${resolved.routes.length} 条默认路线，请选择要走哪一条：${list}。`, {
              defaultRoutes: resolved.routes.map(r => ({ id: r.id, name: r.name, pointCount: r.points.length, points: r.points }))
            }),
            bindings: bound
          };
        }
        const eligible = new Set(filters[index].error ? [] : filterPoints(catalog, deviceId, filters[index].filters).map(idOf));
        const requestedAreas = filters[index].filters?.area;
        selected = (resolved.routes[0]?.points ?? []).filter(id => eligible.has(id)).map(id => ({ id, requestedAreas }));
      } else if (resolved.notFound) {
        if (!dynamic) {
          const list = resolved.routes.map(r => r.name).join('、');
          return {
            error: problem('DEFAULT_ROUTE_NOT_FOUND', `没有找到默认路线「${resolved.ref}」。可选默认路线：${list}。`, {
              defaultRoutes: resolved.routes.map(r => ({ id: r.id, name: r.name, pointCount: r.points.length, points: r.points }))
            }),
            bindings: bound
          };
        }
      } else {
        const eligible = new Set(filters[index].error ? [] : filterPoints(catalog, deviceId, filters[index].filters).map(idOf));
        const requestedAreas = filters[index].filters?.area;
        selected = (resolved.route?.points ?? []).filter(id => eligible.has(id)).map(id => ({ id, requestedAreas }));
      }
    } else {
      const eligible = new Set(filters[index].error ? [] : filterPoints(catalog, deviceId, filters[index].filters).map(idOf));
      const requestedAreas = filters[index].filters?.area;
      selected = [...eligible].map(id => ({ id, requestedAreas }));
    }
    if (!selected.length) notices.push(notice('PART_EMPTY', `「${summary}」没有符合条件的点位，已略过这一部分。`));
    entries.push(...selected.map(entry => ({ ...entry, index })));
    groups.push({ selector_index: index, summary, points: [] });
  }

  const excluded = new Set();
  for (const [index, query] of (route.exclude ?? []).entries()) {
    const entry = named(query, `exclude:${index}`, undefined, true);
    if (entry.error) return { error: entry.error, bindings: bound };
    excluded.add(entry.id);
  }
  const locations = [], seen = new Set(), points = [], pointStates = [];
  const explicit = entries.filter(entry => entry.key).map(entry => entry.id);
  if (checkDeclaredRoute(explicit, excluded)) return { error: problem('ROUTE_SELF_CONTRADICTION',
    '同一站点被同时指定和排除。排除只用于明确不要去的站点，重复站点会自动去重。') };

  for (const entry of entries) {
    if (seen.has(entry.id) || excluded.has(entry.id)) continue;
    seen.add(entry.id);
    const point = byId.get(entry.id);
    const name = pointLabel(point?.name ?? entry.previousName ?? entry.query ?? '该点位');
    const caps = capabilitiesOf(point);
    const hasCoords = point && (point.lat != null || point.lng != null);
    const validCoords = !hasCoords || (Number.isFinite(point.lat) && Math.abs(point.lat) <= 90
      && Number.isFinite(point.lng) && Math.abs(point.lng) <= 180);
    const validCaps = caps.every(c => Object.hasOwn(defs, c));
    let issue;
    if (!point) issue = problem('POINT_NOT_FOUND', `点位「${name}」已不在点位库中。`);
    else if (point.status === 'disabled') issue = problem('POINT_DISABLED', `「${name}」当前已停用，暂时无法巡检。`);
    else if (point.available_on?.length && !point.available_on.includes(deviceId)) issue = problem('POINT_UNREACHABLE', `${device}暂时无法到达${name}。`);
    else if (!validCoords || !validCaps) issue = problem('POINT_CONFIGURATION', `「${name}」的坐标或检测配置无效。`);
    if (issue) {
      if (!dynamic || issue.code === 'POINT_CONFIGURATION') return { error: issue, bindings: bound };
      notices.push(issue);
      continue;
    }
    const regions = regionsOf(point);
    const region = regionDisplay(point);
    const matchedRegions = Array.isArray(entry.requestedAreas) && entry.requestedAreas.length
      ? regions.filter(r => entry.requestedAreas.includes(r))
      : [];
    groups[entry.index].points.push(entry.id);
    points.push({
      pointId: entry.id,
      ...(hasCoords && { lat: point.lat, lng: point.lng }),
      detections: [],
      capabilities: caps
    });
    pointStates.push([point.status ?? 'enabled', [...(point.available_on ?? [])].sort(), point.name, point.number, region, caps]);
    locations.push({
      point_id: entry.id,
      name,
      number: point.number && pointLabel(point.number),
      region,
      regions,
      ...(matchedRegions.length && { matched_regions: matchedRegions }),
      capabilities: caps,
      detections: [],
      skill: caps.map(c => defs[c]?.name ?? catalog.detections?.[c] ?? c).join('、'),
      match_by: entry.match ?? 'id',
      query: entry.query,
      key: entry.key,
      requestedDetection: entry.detection,
      requestedDetections: entry.detections,
      alternatives: entry.key && !dynamic ? locationOptions(catalog.points, { deviceId, region: scopeArea },
        { query: entry.query, selected: { point_id: entry.id, region, regions, type: point.type } })
        .map(p => ({ ...p, name: pointLabel(p.name), region: pointLabel(p.region) })) : []
    });
  }

  if (!points.length) return { error: problem('EMPTY_SELECTION', `「${groups.map(group => group.summary).join('、')}」目前没有可用点位。`), notices };
  if (!dynamic && checkDeclaredRoute(explicit, excluded, seen)) return { error: problem('ROUTE_INCONSISTENT', '路线中缺少明确指定的站点。') };
  if (scopeArea && locations.some(point => !regionsOf(point).includes(scopeArea))) {
    notices.push(notice('SCOPE_MISMATCH', `当前限定区域为${scopeArea}，本路线包含其他区域的点位。`));
  }
  return { points, pointStates, locations, groups, notices, bindings: bound };
}

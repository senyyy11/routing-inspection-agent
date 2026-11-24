import { availablePoints, locationOptions, resolveLocation } from './location-resolver.js';

const record = value => value && typeof value === 'object' && !Array.isArray(value);
const keys = (value, allowed) => record(value) && Object.keys(value).every(key => allowed.includes(key));
const word = item => typeof item === 'string' && item.trim() && item.length <= 100;
const words = value => Array.isArray(value) && value.every(word);
const explicitPoint = item => word(item) || (keys(item, ['point', 'detection']) && word(item.point)
  && (!Object.hasOwn(item, 'detection') || item.detection === undefined || word(item.detection)));
export const explicitPointName = item => typeof item === 'string' ? item : item?.point;
export const explicitPointDetection = item => typeof item === 'string' ? undefined : item?.detection;
export const validFilters = value => keys(value, ['area', 'detection']) && Object.values(value).every(words);

export function validRoute(route) {
  return keys(route, ['selectors', 'exclude']) && Array.isArray(route.selectors)
    && route.selectors.length >= 1 && route.selectors.length <= 10
    && (!Object.hasOwn(route, 'exclude') || words(route.exclude)) && route.selectors.every(selector =>
      keys(selector, ['mode', 'points', 'filters', 'order']) && ['all', 'default_route', 'explicit'].includes(selector.mode)
      && (!Object.hasOwn(selector, 'order') || ['configured', 'as_given'].includes(selector.order))
      && (selector.mode === 'explicit' ? Array.isArray(selector.points) && selector.points.length > 0 && selector.points.every(explicitPoint) : !Object.hasOwn(selector, 'points'))
      && (!Object.hasOwn(selector, 'filters') || validFilters(selector.filters)));
}

export const pointLabel = value => String(value ?? '').replace(/\b(?:p\d+|point_id|selector|mode)\b/gi, '该点位');
const regionOf = point => point.region ?? point.area;
const idOf = point => point.point_id ?? point.id;
const notice = (code, text) => ({ code, text: pointLabel(text) });
const problem = (code, text, extra) => ({ ...notice(code, text), ...extra });
const includes = (list, value) => !list?.length || list.includes(value);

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
      routeBindings: Object.fromEntries(points.flatMap((p, i) => p.pointId || p.detection ? [[`0:${i}`,
        { id: p.pointId, match: p.matchBy, detection: p.detection }]] : [])), routeScopeArea: area };
  }
  return { ...rest, ...(route || points ? { invalidRoute: true } : {}) };
}

export function validateFilters(catalog, filters = {}, allowRemovedAreas = false) {
  const areas = [...new Set(catalog.points.map(regionOf))];
  const detection = Object.fromEntries(Object.entries(catalog.detections).flatMap(([id, name]) => [[id, id], [name, id]]));
  for (const area of filters.area ?? []) if (!allowRemovedAreas && !areas.includes(area)) return { error: problem('UNKNOWN_FILTER_VALUE',
    `没有找到区域「${area}」。${areas.length ? `可选区域：${areas.join('、')}。` : ''}`) };
  for (const value of filters.detection ?? []) if (!Object.hasOwn(detection, value)) return { error: problem('UNKNOWN_FILTER_VALUE',
    `没有找到检测类型「${value}」。可选检测类型：${Object.values(catalog.detections).join('、')}。`) };
  return { filters: { area: filters.area, detection: filters.detection?.map(value => detection[value]) } };
}

export function filterPoints(catalog, deviceId, filters = {}) {
  return availablePoints(catalog.points, { deviceId }).filter(point =>
    includes(filters.area, regionOf(point)) && includes(filters.detection, point.detection));
}

function selectorSummary(selector, catalog) {
  if (selector.mode === 'explicit') return '指定点位';
  const { area, detection } = selector.filters ?? {};
  const range = (area ?? []).join('、');
  const skills = (detection ?? []).map(value => catalog.detections[value] ?? value).join('、');
  if (selector.mode === 'default_route') return [range, skills, '默认路线'].filter(Boolean).join(' · ');
  return skills ? `${range}${skills}点位` : `${range}全部点位`;
}

export function expandRoute(route, catalog, deviceId, { scopeArea, bindings = {}, dynamic = false,
  resolve = (query, scope) => resolveLocation(query, catalog.points, scope), warn = true } = {}) {
  if (!validRoute(route)) return { error: problem('INVALID_ROUTE', '请重新说明要巡检的点位或范围。') };
  const filters = route.selectors.map(selector => selector.mode === 'explicit' ? {} : validateFilters(catalog, selector.filters, dynamic));
  const invalid = filters.find(item => item.error);
  if (invalid && !dynamic) return invalid;
  // Removed area values in recurring rules simply cease matching any point.
  const byId = new Map(catalog.points.map(point => [idOf(point), point]));
  const configOrder = new Map(catalog.points.map((point, index) => [idOf(point), index]));
  const device = catalog.devices.find(item => item.id === deviceId)?.name ?? '当前设备';
  const notices = [], groups = [], entries = [], bound = { ...bindings };
  function named(query, key, area, exclusion = false, requestedDetection) {
    const saved = bound[key];
    const result = saved?.id ? null : resolve(query, { scope_area: area, includeUnavailable: true, thresholds: catalog.locationThresholds });
    if (result && result.status !== 'resolved') {
      const candidates = result.candidates;
      const names = candidates.map(point => `${point.name}（${point.region}）`).join('、');
      if (result.status === 'out_of_scope') return { error: problem('POINT_OUT_OF_SCOPE',
        `「${query}」不在当前限定的${area}，范围外匹配到${names}。你可以取消区域限制，或切换到对应区域。`,
        { scopeOptions: [...new Set(candidates.map(p => p.region))] }) };
      const ambiguous = result.status === 'ambiguous';
      const label = ambiguous ? `「${query}」对应多个点位，请选择` : `没有找到点位「${query}」`;
      const options = ambiguous ? candidates : locationOptions(catalog.points, { deviceId, region: area }, { query, matches: candidates });
      if (requestedDetection && !saved?.detection) bound[key] = { ...saved, detection: requestedDetection };
      return { error: problem(ambiguous ? 'POINT_AMBIGUOUS' : 'POINT_NOT_FOUND',
        `${label}${options.length ? `。你可以选择：${options.map(p => `${p.name}（${p.region}）`).join('、')}` : ''}。`,
        { choice: { key, query: pointLabel(query), candidates: options.map(p => ({ ...p, name: pointLabel(p.name), region: pointLabel(p.region) })) } }) };
    }
    const match = result?.candidates[0];
    const id = saved?.id ?? match.point_id;
    const detection = requestedDetection ?? saved?.detection;
    bound[key] = { ...saved, id, match: saved?.match ?? match?.match_by, name: byId.get(id)?.name ?? saved?.name,
      ...(detection && { detection }) };
    if (exclusion) return { id };
    return { id, key, query: pointLabel(query), match: bound[key].match, previousName: bound[key].name, detection };
  }
  for (const [index, selector] of route.selectors.entries()) {
    const summary = pointLabel(selectorSummary(selector, catalog));
    let selected = [];
    if (selector.mode === 'explicit') {
      if (warn && Object.hasOwn(selector, 'filters')) console.warn('Ignoring filters on explicit route selector', index);
      for (const [position, item] of selector.points.entries()) {
        const entry = named(explicitPointName(item), `${index}:${position}`, scopeArea, false, explicitPointDetection(item));
        if (entry.error) return { error: entry.error, bindings: bound };
        selected.push(entry);
      }
      if (selector.order !== 'as_given') selected.sort((a, b) => (configOrder.get(a.id) ?? Infinity) - (configOrder.get(b.id) ?? Infinity));
    } else {
      const eligible = new Set(filters[index].error ? [] : filterPoints(catalog, deviceId, filters[index].filters).map(idOf));
      const source = selector.mode === 'default_route' ? catalog.defaultRoute : [...eligible];
      selected = source.filter(id => eligible.has(id)).map(id => ({ id }));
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
    let issue;
    if (!point) issue = problem('POINT_NOT_FOUND', `点位「${name}」已不在点位库中。`);
    else if (point.status === 'disabled') issue = problem('POINT_DISABLED', `「${name}」当前已停用，暂时无法巡检。`);
    else if (point.available_on && !point.available_on.includes(deviceId)) issue = problem('POINT_UNREACHABLE', `${device}暂时无法到达${name}。`);
    else if (!Number.isFinite(point.lat) || Math.abs(point.lat) > 90 || !Number.isFinite(point.lng) || Math.abs(point.lng) > 180
      || !Object.hasOwn(catalog.detections, point.detection)) issue = problem('POINT_CONFIGURATION', `「${name}」的坐标或检测配置无效。`);
    if (issue) {
      if (!dynamic || issue.code === 'POINT_CONFIGURATION') return { error: issue, bindings: bound };
      notices.push(issue);
      continue;
    }
    groups[entry.index].points.push(entry.id);
    points.push({ pointId: entry.id, lat: point.lat, lng: point.lng, detection: point.detection });
    pointStates.push([point.status ?? 'enabled', [...(point.available_on ?? [])].sort(), point.name, point.number, regionOf(point)]);
    locations.push({ point_id: entry.id, name, number: point.number && pointLabel(point.number), region: regionOf(point), skill: catalog.detections[point.detection],
      match_by: entry.match ?? 'id', query: entry.query, key: entry.key, requestedDetection: entry.detection,
      alternatives: entry.key && !dynamic ? locationOptions(catalog.points, { deviceId, region: scopeArea },
        { query: entry.query, selected: { point_id: entry.id, region: regionOf(point), type: point.type } })
        .map(p => ({ ...p, name: pointLabel(p.name), region: pointLabel(p.region) })) : [] });
  }
  if (!points.length) return { error: problem('EMPTY_SELECTION', `「${groups.map(group => group.summary).join('、')}」目前没有可用点位。`), notices };
  if (!dynamic && checkDeclaredRoute(explicit, excluded, seen)) return { error: problem('ROUTE_INCONSISTENT', '路线中缺少明确指定的站点。') };
  if (scopeArea && locations.some(point => point.region !== scopeArea)) notices.push(notice('SCOPE_MISMATCH',
    `当前限定区域为${scopeArea}，本路线包含其他区域的点位。`));
  return { points, pointStates, locations, groups, notices, bindings: bound };
}

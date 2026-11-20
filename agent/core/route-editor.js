import { resolveLocation } from './location-resolver.js';
import { pointLabel } from './route-selector.js';

const pointId = point => point.point_id ?? point.id;
const sameOrder = (a, b) => a.length === b.length && a.every((id, index) => id === b[index]);
const name = value => typeof value === 'string' && value.trim() && value.length <= 100;
const names = values => Array.isArray(values) && values.length > 0 && values.every(name);
const keys = (value, ...expected) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
const validWhere = value => ['front', 'end'].includes(value)
  || (keys(value, 'before') && name(value.before)) || (keys(value, 'after') && name(value.after));

export function validRouteEdit(operations) {
  return Array.isArray(operations) && operations.length >= 1 && operations.length <= 10 && operations.every(edit => {
    if (edit?.op === 'replace') return keys(edit, 'op', 'from', 'to') && name(edit.from) && names(edit.to);
    if (edit?.op === 'remove') return keys(edit, 'op', 'points') && names(edit.points);
    return ['move', 'insert'].includes(edit?.op) && keys(edit, 'op', 'points', 'where') && names(edit.points) && validWhere(edit.where);
  });
}

export function editMentions(operations) {
  return operations.flatMap(edit => edit.op === 'replace' ? [edit.from, ...edit.to]
    : [...edit.points, ...Object.values(typeof edit.where === 'object' ? edit.where : {})]);
}

export function checkEditConsistency(before, operations, after) {
  const included = new Set();
  const removed = new Set();
  for (const edit of operations) {
    if (edit.op === 'remove' || edit.op === 'replace') {
      for (const id of edit.op === 'replace' ? [edit.from] : edit.points) removed.add(id);
    }
    if (edit.op !== 'remove') {
      for (const id of edit.op === 'replace' ? edit.to : edit.points) included.add(id);
    }
  }
  const result = new Set(after);
  return result.size === after.length
    && [...included].every(id => result.has(id))
    && [...removed].every(id => !result.has(id))
    && before.every(id => removed.has(id) || result.has(id))
    && after.every(id => included.has(id) || before.includes(id));
}

export function editRoute(before, operations, catalog, { area, selections = {}, decisions = {}, trace } = {}) {
  if (!validRouteEdit(operations)) return { error: { code: 'INVALID_ROUTE_EDIT', text: '请重新说明要修改的站点及位置。' } };
  let points = [...before];
  const resolved = [];
  const resolve = (query, inRoute) => {
    const key = JSON.stringify([query, inRoute]);
    const pool = inRoute ? catalog.points.filter(point => points.includes(pointId(point))) : catalog.points;
    const selected = selections[key];
    if (selected && pool.some(point => pointId(point) === selected)) return { id: selected };
    const result = resolveLocation(query, pool, { scope_area: inRoute ? undefined : area, includeUnavailable: true, thresholds: catalog.locationThresholds });
    if (result.status === 'resolved') return { id: result.candidates[0].point_id };
    const label = pointLabel(query);
    if (result.status === 'ambiguous') return { error: { code: 'POINT_AMBIGUOUS', text: `「${label}」对应多个点位，请选择。`,
      clarification: { about: 'task', reason: 'ambiguous_ref' }, key, candidates: result.candidates } };
    if (result.status === 'out_of_scope') return { error: { code: 'POINT_OUT_OF_SCOPE', text: `「${label}」不在当前限定的${area}。` } };
    const global = inRoute && resolveLocation(query, catalog.points, { includeUnavailable: true, thresholds: catalog.locationThresholds });
    return { error: { code: inRoute ? 'POINT_NOT_IN_ROUTE' : 'POINT_NOT_FOUND',
      text: inRoute ? `路线里没有「${label}」。` : `没有找到点位「${label}」。`,
      ...(global?.status === 'resolved' && { missing: query }) } };
  };
  for (const [index, edit] of operations.entries()) {
    const fail = error => {
      trace?.('route_edit_operation', { index, op: edit.op, error: error.code });
      return { error: { ...error, text: `第 ${index + 1} 步：${error.text}`, index } };
    };
    const queries = edit.op === 'replace' ? edit.to : edit.points;
    const inRoute = ['move', 'remove'].includes(edit.op);
    const decision = decisions[index];
    const matches = queries.map(query => resolve(query, inRoute && !decision?.include?.includes(query)));
    const failed = matches.find(item => item.error);
    if (failed) return fail(failed.error);
    const ids = matches.map(item => item.id);
    if (new Set(ids).size !== ids.length) return fail({ code: 'DUPLICATE_POINT', text: '同一步重复指定了同一个站点。' });
    if (edit.op === 'replace') {
      const from = resolve(edit.from, true);
      if (from.error) return fail(from.error);
      if (ids.length === 1 && ids[0] === from.id) {
        trace?.('route_edit_operation', { index, op: edit.op, from: from.id, to: ids, unchanged: true });
        continue;
      }
      if (ids.some(id => points.includes(id) && id !== from.id)) return fail({ code: 'POINT_ALREADY_IN_ROUTE', text: '替换后的点位已在路线其他位置。' });
      if (ids.includes(from.id) && ids.length > 1) return fail({ code: 'INVALID_ROUTE_EDIT', text: '请明确是保留原站并新增点位，还是替换原站。' });
      points.splice(points.indexOf(from.id), 1, ...ids);
      resolved.push({ op: edit.op, from: from.id, to: ids });
    } else if (edit.op === 'remove') {
      const added = ids.filter((id, offset) => decision?.include?.includes(queries[offset]) && !points.includes(id));
      const removed = ids.filter(id => !added.includes(id));
      points = [...points.filter(id => !removed.includes(id)), ...added];
      resolved.push({ op: edit.op, points: removed });
      if (added.length) resolved.push({ op: 'insert', points: added, where: 'end' });
    } else {
      const where = edit.where;
      let anchor;
      if (typeof where === 'object') {
        const match = resolve(where.before ?? where.after, true);
        if (match.error) return fail(match.error.code === 'POINT_AMBIGUOUS' ? match.error
          : { code: 'INVALID_ANCHOR', text: '相对位置所引用的站点不在路线里。' });
        anchor = match.id;
        if (ids.includes(anchor)) return fail({ code: 'INVALID_ANCHOR', text: '不能以要移动或插入的站点作为相对位置。' });
      }
      if (edit.op === 'insert' && ids.some(id => points.includes(id)) && !decision?.moveExisting) {
        return fail({ code: 'POINT_ALREADY_IN_ROUTE', text: '指定点位已在路线里。', canMove: true });
      }
      const remaining = points.filter(id => !ids.includes(id));
      const offset = where === 'front' ? 0 : where === 'end' ? remaining.length
        : remaining.indexOf(anchor) + Number(Object.hasOwn(where, 'after'));
      remaining.splice(offset, 0, ...ids);
      points = remaining;
      resolved.push({ op: decision?.moveExisting ? 'move' : edit.op, points: ids, where });
    }
    trace?.('route_edit_operation', { index, ...resolved.at(-1) });
  }
  if (!points.length) return { error: { code: 'EMPTY_SELECTION', text: '编辑后路线没有点位，请至少保留一站。' } };
  const consistent = checkEditConsistency(before, resolved, points);
  trace?.('route_edit_consistency', { valid: consistent });
  if (!consistent) return { error: { code: 'ROUTE_INCONSISTENT', text: '编辑后路线与所指定的站点不一致。' } };
  return { points, operations: resolved, unchanged: sameOrder(before, points) };
}

export function routeDifference(before, after, catalog, operations = []) {
  if (!before || sameOrder(before, after)) return undefined;
  const display = id => pointLabel(catalog.points.find(point => pointId(point) === id)?.name ?? '已移除点位');
  const added = after.filter(id => !before.includes(id));
  const removed = before.filter(id => !after.includes(id));
  const beforeShared = before.filter(id => after.includes(id));
  const afterShared = after.filter(id => before.includes(id));
  const moved = [...new Set(operations.filter(edit => edit.op === 'move').flatMap(edit => edit.points))].filter(id => after.includes(id));
  const orderChanged = !sameOrder(beforeShared, afterShared);
  return { beforeCount: before.length, afterCount: after.length, added: added.map(display), removed: removed.map(display),
    ...(orderChanged && { reordered: (moved.length ? moved : afterShared).map(display),
      movedToFront: operations.length === 1 && operations[0].where === 'front' }),
    warn: after.length < before.length && !operations.length };
}

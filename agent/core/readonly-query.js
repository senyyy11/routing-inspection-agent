import { resolveDeviceScope } from './device-scope.js';
import { resolveQueryRef } from './query-reference.js';
import { queryRegistry } from './query-readers.js';
import { validFilters } from './route-selector.js';
import { occurrenceOn } from '../backend/schedule-time.js';
import { currentTaskAttributes, deviceCurrentResults } from './current-device-task.js';

const safeText = value => typeof value === 'string' && value.trim() && value.length <= 100;
const record = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => keys.includes(key));
const labels = Object.fromEntries(Object.entries(queryRegistry).map(([subject, value]) => [subject, value.label]));
const attrs = subject => Object.keys(queryRegistry[subject].attributes);
export const queryCatalog = Object.keys(queryRegistry).map(subject => `${subject}: ${attrs(subject).join(', ')}`).join('；');
export const queryHelp = '请说明想查询的对象和信息，例如「默认路线有哪些点位」或「上一个任务的优先级」。';

export function validateQueries(queries, fromUi = false) {
  if (!Array.isArray(queries) || queries.length < 1 || queries.length > 3) return null;
  const result = [];
  for (const query of queries) {
    if (!record(query, ['subject', 'attributes', 'ref', 'device_scope', 'filters']) || typeof query.subject !== 'string' || !Object.hasOwn(queryRegistry, query.subject)
      || !Array.isArray(query.attributes) || !query.attributes.length || !query.attributes.every(safeText)) return null;
    const ref = Object.hasOwn(query, 'ref') ? query.ref : { kind: 'none' };
    if (!record(ref, ['kind', 'value']) || !['none', 'current', 'last', 'named', ...(fromUi ? ['id'] : [])].includes(ref.kind)
      || (['id', 'named'].includes(ref.kind) ? !safeText(ref.value) : Object.hasOwn(ref, 'value'))) return null;
    if (Object.hasOwn(query, 'filters') && (query.subject !== 'point' || !validFilters(query.filters))) return null;
    let device_scope;
    if (Object.hasOwn(query, 'device_scope')) {
      const scope = query.device_scope;
      const kind = scope?.scope ?? 'bound';
      if (!['device', 'task'].includes(query.subject) || !record(scope, ['scope', 'names'])
        || !['bound', 'all', 'named'].includes(kind)) return null;
      if (kind === 'named') {
        if (!Array.isArray(scope.names) || !scope.names.length || scope.names.length > 50 || !scope.names.every(safeText)) return null;
        device_scope = { scope: 'named', names: scope.names };
      } else {
        if (Object.hasOwn(scope, 'names') && scope.names != null
          && (!Array.isArray(scope.names) || scope.names.length > 50 || !scope.names.every(safeText))) return null;
        device_scope = { scope: kind };
      }
    }
    result.push({ ...query, ...(device_scope && { device_scope }), ref, attributes: [...new Set(query.attributes)] });
  }
  return result;
}

export function safeQueryText(text, identifiers = []) {
  let safe = String(text ?? '');
  for (const id of [...new Set(identifiers.filter(id => typeof id === 'string' && id.length > 3))].sort((a, b) => b.length - a.length)) {
    safe = safe.replaceAll(id, '该对象');
  }
  return safe.replace(/\b(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{8}|p\d+|task_id|draft_id|subject|attribute)\b/gi, '该对象');
}

export function renderQueryResult(result, polished) {
  const values = result.values ?? [];
  const label = result.subject_label;
  const rendered = typeof polished === 'string' && safeQueryText(polished) === polished && polished.includes(label)
    && values.every(item => polished.includes(item.value));
  if (rendered) return { text: polished, template_fallback: false };
  if (result.status === 'none_current' && !values.length) return { text: `当前没有${label}。`, template_fallback: Boolean(polished) };
  if (result.status === 'need_clarification' && !values.length) return { text: `${label}：请明确要查询哪一条。`, template_fallback: Boolean(polished) };
  if (result.status === 'not_found' && !values.length) return { text: `${label}：没有找到对应记录。`, template_fallback: Boolean(polished) };
  if (!values.length) return { text: `${label}：没有可查询的信息。`, template_fallback: Boolean(polished) };
  const content = values.map(item => `${item.label ? `${item.label}：` : ''}${item.value}${item.note ? `。${item.note}` : ''}`).join('；');
  const join = label.startsWith('默认路线（') && values.length === 1 && values[0].attribute === 'default_priority' ? '的'
    : values[0].attribute === 'device_state' && content.startsWith('当前空闲') ? '' : '：';
  return { text: `${label}${join}${content}${/[。！？]$/u.test(content) ? '' : '。'}`, template_fallback: Boolean(polished) };
}

function requestedDevice(scope) {
  if (scope?.scope === 'all') return { scope: 'all', device_ids: [] };
  if (scope?.scope === 'named') return { scope: scope.names.length === 1 ? 'one' : 'many', device_ids: scope.names };
}

// Old intent names enter through this adapter; all reference and reader rules remain in one place.
export function legacyQuery(input) {
  const deviceAttributes = { device_status: 'status', device_battery: 'battery', device_alarms: 'alarms', current_task: 'current_task' };
  const ref = input.selectedTaskId ? { kind: 'id', value: input.selectedTaskId } : input.targetTaskId
    ? { kind: 'named', value: input.targetTaskId } : { kind: 'none' };
  const device_scope = input.device?.scope === 'all' ? { scope: 'all' } : input.device
    ? { scope: 'named', names: input.device.device_ids } : undefined;
  const query = (subject, attributes, ref = { kind: 'none' }, extra = {}) => ({ subject, attributes, ref, ...extra });
  if (input.intent === 'model_info') return { queries: [query('assistant', ['model'])] };
  if (Object.hasOwn(deviceAttributes, input.intent) || (input.intent === 'alarms' && input.device && ref.kind === 'none')) {
    return { queries: [query('device', [deviceAttributes[input.intent] ?? 'alarms'], undefined, { device_scope })] };
  }
  if (['status', 'alarms', 'images'].includes(input.intent)) {
    return { queries: [query('task', [input.intent], ref, { device_scope })], legacy: { limit: input.limit, sessionDevices: !device_scope } };
  }
  if (['list_locations', 'resolve_location'].includes(input.intent)) return { queries: [query('point',
    [input.intent === 'list_locations' ? 'list' : 'detail'], undefined,
    { filters: input.filters ?? (input.area && input.intent === 'list_locations' ? { area: [input.area] } : undefined) })],
  legacy: { pointDevice: input.device, locations: input.queries, area: input.area } };
  if (['list_schedules', 'get_schedule', 'list_runs'].includes(input.intent)) return { queries: [query('schedule',
    input.intent === 'list_schedules' ? ['list'] : input.intent === 'get_schedule' ? ['status', 'route'] : ['last_run'],
    input.scheduleId ? { kind: 'named', value: input.scheduleId } : undefined)], legacy: { scheduleDay: input.scheduleDay, listRuns: input.intent === 'list_runs' } };
  return null;
}

export async function readQueries(queries, context, legacy) {
  const { session, tools, catalog, scheduleService, trace } = context;
  const now = context.now ?? Date.now(), zone = context.zone ?? 'Asia/Shanghai';
  const cache = new Map();
  const once = (key, fn) => {
    if (!cache.has(key)) cache.set(key, Promise.resolve().then(fn));
    return cache.get(key);
  };
  const results = [], queryOptions = [], extras = {}, texts = [];
  for (const query of queries) {
    const entry = queryRegistry[query.subject];
    const followsDevice = query.subject === 'device' || query.subject === 'task' && query.ref.kind === 'current';
    const pronoun = /它|该设备|这台|那台|这只|那只/u.test(context.text ?? '');
    const explicit = followsDevice ? catalog.devices.filter(device => [device.name, ...(device.aliases ?? [])]
      .some(name => context.text?.includes(name))) : [];
    const defaultId = followsDevice && pronoun && (!query.device_scope || query.device_scope.scope === 'bound')
      ? context.queryFocus ?? session.deviceId : session.deviceId;
    const named = explicit.length === 1 ? { scope: 'one', device_ids: [explicit[0].id] } : undefined;
    const selection = ['assistant', 'capability', 'session'].includes(query.subject) ? { devices: [] }
      : resolveDeviceScope(catalog, requestedDevice(query.device_scope) ?? legacy?.pointDevice ?? named, defaultId, query.subject === 'point');
    const devices = legacy?.sessionDevices && query.subject === 'task' ? catalog.devices : selection.devices ?? [];
    if (!selection.error && followsDevice && devices.length === 1 && explicit.some(device => device.id === devices[0].id)) context.setQueryFocus?.(devices[0].id);
    if (!selection.error && query.subject === 'task' && query.ref.kind === 'current') {
      const supported = query.attributes.filter(attribute => Object.hasOwn(currentTaskAttributes, attribute));
      trace?.('query_reference', { query, status: supported.length ? 'device_first' : 'unsupported', devices: devices.map(d => d.id) });
      const raw = supported.length ? await deviceCurrentResults({ ...context, now, zone, devices, once }, supported)
        : devices.map(device => ({ status: 'unsupported', subject_label: device.name, values: [], identifiers: [] }));
      for (const { identifiers, ...result } of raw) {
        const safe = value => safeQueryText(value, [...identifiers, ...catalog.devices.map(d => d.id)]);
        result.subject_label = safe(result.subject_label);
        if (supported.length !== query.attributes.length) result.values.push({ label: '', value: `这项信息暂时查不到。设备当前任务可以查询：${Object.values(currentTaskAttributes).map(a => a.label).join('、')}` });
        result.values = result.values.map(value => ({ ...value, value: safe(value.value) }));
        trace?.('query_reader', { subject: query.subject, readers: supported, result });
        texts.push(renderQueryResult(result).text);
        results.push(result);
      }
      continue;
    }
    const supported = query.attributes.filter(attribute => Object.hasOwn(entry.attributes, attribute));
    let resolved = { status: 'ok', label: entry.label };
    let tasks = session.tasks ?? [], drafts = [], schedules = [];
    if (selection.error) resolved = { status: 'not_found', label: entry.label, error: selection.error };
    else if (!supported.length) resolved = { status: 'unsupported', label: entry.label };
    else if (entry.reference) {
      if (query.subject === 'schedule') {
        if (!scheduleService) resolved = { status: 'unsupported', label: entry.label, error: '当前没有可查询的定时规则服务' };
        else {
          schedules = await once('schedules', () => scheduleService.list());
          if (legacy?.scheduleDay) schedules = schedules.filter(rule => ['active', 'updating'].includes(rule.state)
            && !rule.blocked_days.includes(legacy.scheduleDay) && occurrenceOn(rule.config.timing, legacy.scheduleDay));
        }
      } else {
        if (query.subject === 'task' && tools.readQueryTasks) tasks = await once(`tasks:${legacy?.currentChoice ? devices.map(d => d.id).join(',') : ''}`,
          () => tools.readQueryTasks(legacy?.currentChoice ? devices.map(d => d.id) : []));
        drafts = await once('drafts', () => tools.readQueryDrafts?.() ?? []);
      }
      if (resolved.status === 'ok') resolved = resolveQueryRef(query, { session, tasks, draftHistory: drafts, schedules, devices, now, zone, legacy });
    }
    const defaultRoute = query.subject === 'route_config' ? catalog.defaultRoute.map(id => catalog.points.find(point => point.id === id))
      .filter(Boolean).map(point => ({ ...point, skill: catalog.detections[point.detection] })) : [];
    if (query.subject === 'route_config') resolved.label += `（共 ${defaultRoute.length} 个点位）`;
    if (query.subject === 'device' && devices.length === 1 && resolved.status === 'ok') resolved.label = devices[0].name;
    if (query.subject === 'session' && supported.length === 1 && resolved.status === 'ok') resolved.label = entry.attributes[supported[0]].label;
    trace?.('query_reference', { query, status: resolved.status, selected: resolved.item?.id, candidates: resolved.choices?.map(option => option.item.id) ?? [] });
    const identifiers = [...tasks.flatMap(item => [item.id, item.taskId]), ...schedules.map(item => item.id), ...drafts.map(item => item.id),
      session.pending?.id, ...catalog.devices.map(item => item.id), ...catalog.points.map(item => item.id)];
    const safe = text => safeQueryText(text, identifiers);
    const result = { status: resolved.status, subject_label: safe(resolved.label), values: [] };
    if (resolved.error) result.values.push({ label: '', value: safe(resolved.error) });
    if (resolved.choices?.length) {
      result.options = resolved.choices.map(option => ({ label: safe(option.label) }));
      resolved.choices.forEach((option, index) => {
        queryOptions.push({ label: result.options[index].label, subject: query.subject, id: option.item.id,
          attributes: query.attributes, ...(query.device_scope && { deviceScope: query.device_scope }),
          ...(query.ref.kind === 'current' && query.subject === 'task' && { current: true }), ...(legacy?.limit && { limit: legacy.limit }) });
      });
    }
    const deviceStatusEntries = [];
    if (resolved.status === 'ok') for (const attribute of supported) {
      const reader = entry.attributes[attribute];
      let read;
      try { read = await reader.read({ ...context, query, legacy, now, zone, devices, item: resolved.item, once, defaultRoute, scheduleRows: schedules }); }
      catch (error) {
        trace?.('query_error', { subject: query.subject, attribute, code: error.code ?? error.name });
        read = { status: 'unsupported', value: '暂时无法读取这项信息' };
      }
      const value = typeof read === 'object' ? read : { value: read };
      if (value.status && value.status !== 'ok') result.status = value.status;
      if (value.as_of) result.as_of = value.as_of;
      const label = query.subject === 'device' || query.subject === 'point' || (query.subject === 'session' && supported.length === 1) ? '' : reader.label;
      // The model reader validates provider identifiers separately from internal task/point identifiers.
      const display = query.subject === 'assistant' && attribute === 'model' ? value.value : safe(value.value);
      const item = { attribute, label, value: display, ...(value.note && { note: safe(value.note) }) };
      if (query.subject === 'device' && value.deviceLines) deviceStatusEntries.push({ item, lines: value.deviceLines });
      result.values.push(item);
      if (value.extra?.images) extras.images = [...(extras.images ?? []), ...value.extra.images.map(image =>
        ({ ...image, label: safe(image.label ?? '巡检图片') }))];
      if (value.extra?.locationResults) extras.locationResults = value.extra.locationResults;
      if (value.extra?.scopeOptions) extras.scopeOptions = value.extra.scopeOptions.filter(name => safe(name) === name);
    }
    if (deviceStatusEntries.length > 1) {
      if (devices.length === 1) {
        const merged = new Map(), drop = new Set();
        for (const { item, lines } of deviceStatusEntries) {
          const unavailable = lines[0]?.unavailable;
          if (!unavailable) continue;
          const group = merged.get(unavailable.detail);
          if (group) {
            if (!group.labels.includes(unavailable.label)) group.labels.push(unavailable.label);
            group.item.value = safe(`${group.labels.join('、')}未确认（未取得回执）。${unavailable.detail}`);
            drop.add(item);
          } else {
            merged.set(unavailable.detail, { item, labels: [unavailable.label] });
          }
        }
        if (drop.size) result.values = result.values.filter(item => !drop.has(item));
      } else if (devices.length > 1) {
        const byDevice = devices.map((device, index) => {
          const parts = [], unavailableByDetail = new Map();
          for (const { lines } of deviceStatusEntries) {
            const line = lines[index];
            if (!line) continue;
            if (line.unavailable) {
              const labels = unavailableByDetail.get(line.unavailable.detail);
              if (labels) {
                if (!labels.includes(line.unavailable.label)) labels.push(line.unavailable.label);
              } else {
                const entryLabels = [line.unavailable.label];
                unavailableByDetail.set(line.unavailable.detail, entryLabels);
                parts.push({ detail: line.unavailable.detail, labels: entryLabels });
              }
            } else {
              parts.push({ text: line.value });
            }
          }
          const summary = parts.map(part => part.text ?? `${part.labels.join('、')}未确认（未取得回执）。${part.detail}`).join('；');
          return `${device.name}：${summary}`;
        });
        const first = deviceStatusEntries[0].item;
        const drop = new Set(deviceStatusEntries.slice(1).map(entry => entry.item));
        first.value = safe(byDevice.join('\n'));
        result.values = result.values.filter(item => !drop.has(item));
      }
    }
    if (resolved.status === 'unsupported' || supported.length !== query.attributes.length) {
      if (resolved.status === 'ok') result.status = 'unsupported';
      result.values.push({ label: '', value: `这项信息暂时查不到。${labels[query.subject]}可以查询：${Object.values(entry.attributes).map(item => item.label).join('、')}` });
    }
    trace?.('query_reader', { subject: query.subject, readers: resolved.status === 'ok' ? supported : [], result });
    const rendered = renderQueryResult(result);
    texts.push(rendered.text);
    results.push(result);
  }
  const text = texts.join('\n');
  trace?.('query_reply', { text, template_fallback: false, renderer: 'template' });
  return { text, readonly: true, queryResults: results, ...(queryOptions.length && { queryOptions }), ...extras };
}

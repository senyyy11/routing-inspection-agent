import { catalogDetectionDefs, filterPoints, validateFilters } from '../route/route-selector.js';
import { capabilitiesOf, regionsOf, resolveLocation } from '../semantic/location-resolver.js';
import { inspectionSkill, priorityLabel, priorityLabels } from '../inspection-skill.js';
import { normalizeTaskStatus, scheduleRunLabels, taskLabels, taskStateLabel, terminalTask } from '../task-state.js';
import { queryTime, routeDescription, scheduleStates } from './query-reference.js';
import { currentDeviceTask, currentTaskAttributes, deviceState, deviceUnavailable, readSnapshot } from './current-device-task.js';
import { triValue } from './device-snapshot.js';

const unavailable = { status: 'device_unavailable', value: '设备暂时无法确认当前状态' };
const missing = '没有保存这项信息';
const names = points => points.map(point => point.name ?? point).join(' → ');
const skills = points => points.filter(point => point.skill).map(point => `${point.name}：${point.skill}`).join('；') || missing;
const attr = (label, read) => ({ label, read });
const scheduleRun = { ...scheduleRunLabels, dispatched: '已下发', unknown: '待核实' };

const withDetectionSuffix = name => (/检测$|报警$/u.test(name) ? name : `${name}检测`);

function taskDetectionsText(item, catalog) {
  const details = item.details ?? item.summary ?? {};
  const pts = details.locations ?? details.points ?? [];
  const defs = catalogDetectionDefs(catalog);
  const pointParts = pts
    .filter(p => (Array.isArray(p.detections) && p.detections.length) || p.skill)
    .map(p => `${p.name}：${p.skill || p.detections.map(c => defs[c]?.name ?? catalog?.detections?.[c] ?? c).join('、')}`);
  const globalCodes = details.global_detections ?? item.command?.global_detections ?? [];
  const globalLabels = Array.isArray(details.globalDetectionLabels) && details.globalDetectionLabels.length
    ? details.globalDetectionLabels
    : [
      ...globalCodes.map(c => `${withDetectionSuffix(defs[c]?.name ?? catalog?.detections?.[c] ?? c)}（全程）`),
      ...(defs.fire?.enabled !== false ? ['火情检测（默认全程开启）'] : [])
    ];
  const parts = [];
  if (pointParts.length) parts.push(`点位检测：${pointParts.join('；')}`);
  if (globalLabels.length) parts.push(`全局任务：${globalLabels.join('、')}`);
  return parts.join('；') || missing;
}

function capabilitySummaryNote(catalog) {
  const defs = catalogDetectionDefs(catalog);
  const globalOpts = Object.values(defs).filter(d => d.enabled !== false && d.scope === 'global').map(d => `${withDetectionSuffix(d.name)}（全程）`);
  const alwaysOn = Object.values(defs).filter(d => d.enabled !== false && d.scope === 'always_on').map(d => `${withDetectionSuffix(d.name)}（默认全程开启）`);
  const parts = [];
  if (globalOpts.length) parts.push(`全局可选能力：${globalOpts.join('、')}`);
  if (alwaysOn.length) parts.push(`默认全程开启：${alwaysOn.join('、')}`);
  return parts.length ? `\n${parts.join('；')}。` : '';
}

function savedPriority(item) {
  const details = item.details ?? item.summary;
  return priorityLabel(details?.prioritySnapshot?.priority ?? item.command?.priority ?? item.draft?.priority
    ?? Object.keys(priorityLabels).find(key => priorityLabels[key] === details?.priority || key === details?.priority),
  details?.prioritySnapshot?.priority_source ?? details?.priority_source ?? item.draft?.priority_source);
}

function savedRoute(item) {
  const details = item.details ?? item.summary ?? {};
  const route = details.route ?? item.draft?.route;
  const path = names(details.points ?? details.locations ?? []);
  const source = route ? `${routeDescription(route)}${route.selectors.some(selector => selector.mode === 'default_route') ? '，包含默认路线' : '，未使用默认路线'}` : '路线来源未记录';
  return path ? `${source}。执行顺序：${path}` : source;
}

async function liveTask(context) {
  return context.once('task:' + context.item.id, async () => {
    const item = context.item;
    try { return await context.tools.readTask(item, 'status'); }
    catch { return null; }
  });
}

function unavailableTask(context) {
  const { item } = context;
  const time = queryTime(item.updatedAt, context.zone, context.now);
  return { ...unavailable, value: `${unavailable.value}；最后一次确认${time ? `（${time}）` : ''}：${taskStateLabel(item.status)}`,
    ...(time && { as_of: new Date(item.updatedAt).toISOString() }) };
}

async function taskStatus(context) {
  const { item } = context;
  if (item.kind === 'submit') return item.expiresAt <= context.now ? '已过期' : item.state === 'proposed' ? '待确认' : '已关闭';
  const last = taskStateLabel(item.status);
  if (terminalTask(item.status)) return last;
  const result = await liveTask(context);
  const status = normalizeTaskStatus(result?.status);
  if (!result?.unconfirmed && Object.hasOwn(taskLabels, status)) return taskLabels[status];
  if (status === 'unknown' || status === 'not_found') {
    context.trace?.('device_reconciliation_warning', { deviceId: item.deviceId, deviceTaskId: item.taskId, reason: 'historical_task_missing' });
    return missingHistoricalTask(context);
  }
  return unavailableTask(context);
}

function missingHistoricalTask(context) {
  const time = queryTime(context.item.updatedAt, context.zone, context.now);
  return { ...unavailableTask(context), value: `设备上已找不到该任务，平台记录显示最后状态${time ? `（${time}）` : ''}：${taskStateLabel(context.item.status)}` };
}

const deviceRead = (label, read, action = 'device_status') => attr(label, async context => {
  const lines = await Promise.all(context.devices.map(async device => {
    if (action === 'device_status') {
      const snapshot = await readSnapshot(context, device.id);
      if (snapshot.reachable) return { id: device.id, name: device.name, value: await read(snapshot, context, device) };
      const detail = deviceUnavailable(snapshot, context);
      return { id: device.id, name: device.name, status: 'device_unavailable', as_of: snapshot.lastKnown?.fetched_at,
        unavailable: { label, detail }, value: `${label}未确认（未取得回执）。${detail}` };
    }
    try { return { id: device.id, name: device.name, value: read(await context.once(`${action}:${device.id}`, () => context.tools.deviceAlarms(device.id))) }; }
    catch { return { id: device.id, name: device.name, status: 'device_unavailable', value: `${label}未确认（未取得回执）` }; }
  }));
  return { status: lines.some(line => line.status) ? 'device_unavailable' : 'ok', ...(lines.length === 1 && lines[0].as_of && { as_of: lines[0].as_of }),
    ...(action === 'device_status' && { deviceLines: lines }),
    value: lines.length === 1 ? lines[0].value : lines.map(line => `${line.name}：${line.value}`).join('\n') || '没有已配置的设备' };
});

const pointLine = (point, catalog) => {
  const defs = catalogDetectionDefs(catalog);
  const hasEnabledGlobal = Object.values(defs).some(d => d.enabled !== false && d.scope === 'global');
  const regions = regionsOf(point).join('、') || point.region || point.area || '';
  const caps = capabilitiesOf(point);
  const capText = caps.length
    ? caps.map(c => defs[c]?.name ?? catalog.detections?.[c] ?? c).join('、')
    : (hasEnabledGlobal ? '无点位级检测（仅支持全局检测）' : '无点位级检测（仅常规巡检）');
  return `${point.name}（${[point.number, regions].filter(Boolean).join('，')}） · ${capText}`;
};

export const queryRegistry = {
  route_config: { label: '默认路线', attributes: {
    points: attr('点位', c => {
      if ((c.defaultRoutes?.length ?? 0) > 1) {
        return c.defaultRoutes.map(r => `${r.name}（共 ${r.points.length} 个点位）：${names(r.points) || '暂无点位'}`).join('\n');
      }
      return `创建任务时可以使用这条路线：${names(c.defaultRoute) || '暂无点位'}`;
    }),
    point_count: attr('点位数量', c => {
      if ((c.defaultRoutes?.length ?? 0) > 1) {
        return c.defaultRoutes.map(r => `${r.name}共 ${r.points.length} 个点位`).join('；');
      }
      return `共 ${c.defaultRoute.length} 个点位`;
    }),
    order: attr('执行顺序', c => {
      if ((c.defaultRoutes?.length ?? 0) > 1) {
        return c.defaultRoutes.map(r => `${r.name}：${names(r.points) || '暂无点位'}`).join('\n');
      }
      return names(c.defaultRoute) || '暂无点位';
    }),
    default_priority: attr('任务优先级默认为', c => ({ value: priorityLabels[(c.catalog.skills?.inspection ?? inspectionSkill).default_priority], note: '创建任务时可以另行指定优先级' })),
    detection_items: attr('检测项', c => {
      const routeText = (c.defaultRoutes?.length ?? 0) > 1
        ? c.defaultRoutes.map(r => `${r.name}：${skills(r.points)}`).join('\n')
        : skills(c.defaultRoute);
      return routeText + capabilitySummaryNote(c.catalog);
    })
  } },
  task: { label: '任务', reference: true, attributes: {
    name: attr('任务名称', c => c.item.summary?.name ?? `${routeDescription(c.item.summary?.route)}任务`),
    started_at: attr('开始时间', c => queryTime(c.item.startedAt, c.zone, c.now) || missing),
    status: attr('状态', taskStatus),
    progress: attr('进度', async c => {
      if (c.item.kind === 'submit') return '任务仍待确认，尚无执行进度';
      const value = await liveTask(c);
      if (!terminalTask(c.item.status) && ['unknown', 'not_found'].includes(value?.status)) {
        c.trace?.('device_reconciliation_warning', { deviceId: c.item.deviceId, deviceTaskId: c.item.taskId, reason: 'historical_task_missing' });
        return missingHistoricalTask(c);
      }
      if (!value || value.unconfirmed || value.status === 'unknown') return terminalTask(c.item.status)
        ? taskStateLabel(c.item.status) + '，设备未提供进度' : unavailableTask(c);
      const progress = value.progress ?? value.progressPercent;
      if (typeof progress === 'string' && progress.trim()) return progress;
      return Number.isFinite(progress) && progress >= 0 && progress <= 100 ? `${progress}%` : '设备未提供进度';
    }),
    route: attr('路线', c => savedRoute(c.item)),
    priority: attr('优先级', c => savedPriority(c.item)),
    detection_items: attr('检测项', c => taskDetectionsText(c.item, c.catalog)),
    result: attr('巡检结果', c => {
      const result = c.item.result ?? c.item.summary?.result;
      return Array.isArray(result) ? result.join('；') || '没有记录巡检结果' : result ?? c.item.reason ?? '平台没有保存巡检结果';
    }),
    created_at: attr('创建时间', c => queryTime(c.item.createdAt, c.zone, c.now) || missing),
    device: attr('执行设备', c => c.catalog.devices.find(device => device.id === c.item.deviceId)?.name ?? '设备已不在配置中'),
    // Compatibility for device report actions already exposed in the UI.
    alarms: attr('告警', c => report(c, 'alarms')),
    images: attr('巡检图片', c => report(c, 'images'))
  } },
  draft: { label: '待确认任务', reference: true, attributes: {
    route: attr('路线', c => savedRoute(c.item)),
    priority: attr('优先级', c => savedPriority(c.item)),
    params: attr('参数', c => `${c.item.details?.time ?? '时间未指定'} · ${c.item.details?.count ?? 1} 次 · ${savedPriority(c.item)} · ${taskDetectionsText(c.item, c.catalog)}`),
    status: attr('状态', taskStatus),
    expires_at: attr('确认截止时间', c => queryTime(c.item.expiresAt, c.zone, c.now) || missing)
  } },
  device: { label: '设备', attributes: {
    status: deviceRead('状态', deviceState),
    battery: deviceRead('电量', value => {
      const percent = triValue(value.battery);
      return Number.isFinite(percent) && percent >= 0 && percent <= 100 ? `电量 ${percent}%` : '设备未提供有效电量';
    }),
    current_task: deviceRead('当前任务', async (_value, context, device) => {
      const current = await context.once(`current:${device.id}`, () => currentDeviceTask(context, device));
      if (!current.task) return current.text;
      const priorityValue = currentTaskAttributes.priority.value(current.task, current.matched, context, device.id);
      const priorityText = priorityValue && !priorityValue.includes('优先级')
        ? `${currentTaskAttributes.priority.label}：${priorityValue}`
        : priorityValue;
      return [current.label.slice(device.name.length), priorityText, current.text]
        .filter(Boolean).join('；');
    }),
    pending_tasks: deviceRead('待执行任务', value => triValue(value.pending_tasks)?.map(task => {
      const name = triValue(task.name);
      return name && name !== task.device_task_id && name !== triValue(task.platform_run_id) ? name : '待执行任务';
    }).join('、') ?? (value.pending_tasks.kind === 'absent' ? '没有待执行任务' : '设备未提供待执行任务列表')),
    position: deviceRead('位置', value => {
      const position = triValue(value.position);
      return position?.label ?? (position ? `${position.lat}, ${position.lng}` : '设备未提供当前位置');
    }),
    alarms: deviceRead('告警', value => Array.isArray(value.alarms) ? value.alarms.join('；') || '暂无告警' : '设备未提供可查询的告警数据', 'device_alarms')
  } },
  point: { label: '巡检点位', attributes: {
    list: attr('点位列表', c => {
      const device = c.devices[0];
      const checked = validateFilters(c.catalog, c.query.filters);
      if (checked.error) return { status: 'not_found', value: checked.error.text };
      const points = filterPoints(c.catalog, device?.id, checked.filters);
      const areas = checked.filters.area?.join('、');
      return `${device?.name ?? '当前设备'}有 ${points.length} 个可用点位${areas ? `（${areas}）` : ''}${points.length ? '。\n' : '。'}`
        + points.slice(0, 20).map(point => pointLine(point, c.catalog)).join('\n')
        + (points.length > 20 ? '\n可以指定区域或点位名称继续查询。' : '')
        + capabilitySummaryNote(c.catalog);
    }),
    detail: attr('点位信息', c => {
      const descriptions = c.legacy?.locations ?? (c.query.ref.kind === 'named' ? [c.query.ref.value] : []);
      if (!descriptions.length) return { status: 'need_clarification', value: '请说明要查询的点位名称' };
      const { catalog } = c;
      const checked = validateFilters(catalog, c.query.filters);
      if (checked.error) return { status: 'not_found', value: checked.error.text };
      const points = filterPoints(catalog, c.devices[0]?.id, checked.filters);
      const locationResults = descriptions.map(query => resolveLocation(query, points,
        { scope_area: c.uiScopeArea ?? c.legacy?.area, thresholds: catalog.locationThresholds }));
      const value = locationResults.map(result => {
        const candidates = result.candidates.map(point => `${point.name}（${point.region}）`).join('、');
        if (result.status === 'resolved') return `「${result.query}」对应${pointLine(points.find(point => (point.point_id ?? point.id) === result.candidates[0].point_id), catalog)}`;
        if (result.status === 'out_of_scope') return `「${result.query}」在限定范围之外：${candidates}`;
        return `${result.status === 'ambiguous' ? '需要核对' : '没有找到'}「${result.query}」${candidates ? `，可查看${candidates}` : ''}`;
      }).join('\n') + (locationResults.some(r => r.status === 'resolved') ? capabilitySummaryNote(catalog) : '');
      const scopeOptions = [...new Set(locationResults.filter(result => result.status === 'out_of_scope')
        .flatMap(result => result.candidates.flatMap(p => p.regions?.length ? p.regions : [p.region].filter(Boolean))))];
      return { value, status: locationResults.every(r => r.status === 'resolved') ? 'ok'
        : locationResults.some(r => r.status === 'ambiguous') ? 'need_clarification' : 'not_found', extra: { locationResults, scopeOptions } };
    })
  } },
  schedule: { label: '定时规则', reference: true, attributes: {
    list: attr('规则列表', c => c.scheduleRows.map(rule => {
      const device = c.catalog.devices.find(item => item.id === rule.device_id)?.name ?? '原设备';
      return `${device} · ${rule.config.timing.label} · ${scheduleStates[rule.state] ?? '状态未记录'}`;
    }).join('\n') || '没有符合条件的定时规则'),
    next_run: attr('下次执行', c => queryTime(c.item.nextExecutionAt, c.item.config.timing.timeZone, c.now) || '没有下一次计划执行'),
    last_run: attr('最近执行', async c => {
      const wanted = c.query?.limit ?? c.legacy?.limit;
      const count = Number.isInteger(wanted) && wanted >= 1 ? Math.min(wanted, 50) : c.legacy?.listRuns ? 10 : 1;
      const zone = c.item.config.timing.timeZone;
      const line = (time, state, extra = {}) => [`${queryTime(time, zone, c.now) || '时间未记录'} · ${scheduleRun[state] ?? '状态未记录'}`,
        Array.isArray(extra.results) && extra.results.length ? `结果：${extra.results.join('；')}` : '',
        Array.isArray(extra.alarms) && extra.alarms.length ? `告警：${extra.alarms.join('；')}` : ''].filter(Boolean).join(' · ');
      if (c.item.is_daily && c.item.device_task_id && c.tools?.readTask) {
        // A device-native daily task keeps its own history, so ask the device for the latest `count` executions.
        try {
          const live = await c.tools.readTask({ taskId: c.item.device_task_id, deviceId: c.item.device_id, scheduleId: c.item.id }, 'status', count);
          const entries = Array.isArray(live?.executions) ? live.executions : live && !live.unconfirmed && live.status !== 'unknown' ? [live] : [];
          if (entries.length) return entries.slice(0, count).map(entry => line(entry.executed_at ?? entry.started_at ?? entry.finished_at,
            normalizeTaskStatus(entry.status), entry)).join('\n');
        } catch { /* use the archived task data area below */ }
      }
      const runs = await c.scheduleService.runs(c.item.id, { limit: count });
      return runs.slice(0, count).map(run => line(run.planned_at, run.state, run)).join('\n') || '暂无执行记录';
    }),
    route: attr('路线', c => {
      const params = c.item.config.params;
      const label = params?.routeState?.origin === 'edited' ? '固定点位' : routeDescription(params?.route);
      return `${label}：${(c.item.currentPoints ?? []).join(' → ') || '没有可用点位'}`;
    }),
    status: attr('状态', c => scheduleStates[c.item.state] ?? '状态未记录')
  } },
  assistant: { label: '当前使用的模型', attributes: {
    model: attr('', ({ model }) => {
      const reported = model?.reported;
      if (typeof reported === 'string' && /^[\w.~:/+-]{1,160}$/.test(reported) && !reported.includes('://')) return reported;
      const configured = model?.requested;
      return typeof configured === 'string' && /^[\w.~:/+-]{1,160}$/.test(configured) && !configured.includes('://')
        ? `${configured}（以配置为准，服务商未返回具体版本）` : '尚未配置模型';
    })
  } },
  capability: { label: '我可以', attributes: {
    skills: attr('', c => Object.values(c.catalog.skills ?? { inspection: inspectionSkill }).map(skill => skill.name).join('、')),
    detections: attr('检测能力', c => {
      const defs = catalogDetectionDefs(c.catalog);
      const enabled = Object.values(defs).filter(d => d.enabled !== false);
      const labelOf = d => withDetectionSuffix(d.name ?? c.catalog.detections?.[d.code] ?? d.code);
      const pointList = enabled.filter(d => d.scope === 'point').map(labelOf);
      const globalList = enabled.filter(d => d.scope === 'global').map(labelOf);
      const alwaysOnList = enabled.filter(d => d.scope === 'always_on').map(labelOf);
      const parts = [
        pointList.length
          ? `点位级检测能力：${pointList.join('、')}（按点位支持能力启用）`
          : '点位级检测能力：当前暂无已启用的点位级检测能力',
        globalList.length
          ? `全局可选检测能力：${globalList.join('、')}（全程沿途，单次最多开启 1 项）`
          : '全局可选检测能力：当前暂无已启用的全局可选检测能力（已保留全局能力扩展位）'
      ];
      if (alwaysOnList.length) {
        parts.push(`默认全程开启：${alwaysOnList.join('、')}（无论是否指定均默认执行）`);
      }
      return parts.join('；');
    })
  } },
  session: { label: '当前会话', attributes: {
    scope_area: attr('当前选定区域', c => {
      const area = c.uiScopeArea || null;
      if (area) return `${area}（用于限定点位名称解析）`;
      const regions = [...new Set(c.catalog.points.flatMap(regionsOf))].filter(Boolean);
      return `未限定（不限区域${regions.length ? `；可选区域：${regions.join('、')}` : ''}）`;
    }),
    target_device: attr('当前目标设备', c => {
      const id = c.session.taskDraft?.slots.target_device.value?.id ?? c.session.draftDeviceId ?? c.session.deviceId;
      return c.catalog.devices.find(device => device.id === id)?.name ?? '未指定';
    })
  } }
};

async function report(context, action) {
  const { item, legacy, tools } = context;
  if (!item.taskId) return '任务尚未下发，暂无设备结果';
  let result;
  try { result = await tools.readTask(item, action, legacy?.limit); }
  catch { return { status: 'device_unavailable', value: '未取得设备回执' }; }
  if (!result || result.unconfirmed || result.status === 'unknown') return { status: 'device_unavailable', value: '未取得设备回执' };
  if (action === 'alarms') return Array.isArray(result.alarms) ? result.alarms.join('；') || '设备返回本任务暂无告警' : '设备未提供可查询的告警数据';
  const images = result.images ?? [];
  const value = images.length === 0 ? '当前暂无可用图片' : result.total < (legacy?.limit ?? 1)
    ? `当前共拍摄 ${result.total} 张，已返回全部可用图片` : legacy?.limit ? `已返回 ${images.length} 张图片` : '已返回最近一张图片';
  return { value, extra: { images } };
}

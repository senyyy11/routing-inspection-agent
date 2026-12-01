import { adaptDeviceSnapshot, triValue, unavailableSnapshot } from './device-snapshot.js';
import { priorityLabels } from '../inspection-skill.js';
import { queryTime, routeDescription } from './query-reference.js';

const states = { idle: '空闲', busy: '任务中', returning: '正在返航', charging: '正在充电' };
const taskStates = { queued: '排队中', running: '执行中', paused: '已暂停', cancelling: '取消中' };

export function readSnapshot(context, deviceId) {
  return context.once(`snapshot:${deviceId}`, async () => {
    if (context.tools.readDeviceSnapshot) return context.tools.readDeviceSnapshot(deviceId);
    try {
      const raw = await context.tools.deviceStatus(deviceId);
      context.trace?.('device_response', { deviceId, raw });
      const snapshot = adaptDeviceSnapshot(deviceId, raw, context.now, context.trace);
      context.trace?.('device_snapshot', snapshot);
      return snapshot;
    } catch { return unavailableSnapshot(deviceId, context.now); }
  });
}

export function deviceUnavailable(snapshot, context) {
  const last = snapshot.lastKnown;
  const state = triValue(last?.state);
  const time = last && queryTime(last.fetched_at, context.zone, context.now, true);
  return `暂时无法联系设备，无法确认当前状态${time ? `。最后一次确认于 ${time}${state ? `：${states[state]}（可能不是最新）` : ''}` : ''}`;
}

export function deviceState(snapshot) {
  const state = triValue(snapshot.state);
  return states[state] ?? (snapshot.invalid?.some(field => ['state', 'deviceState'].includes(field))
    ? '设备回报了无法识别的状态' : '设备未提供状态');
}

function taskName(task, matched) {
  const name = triValue(task.name);
  return name && name !== task.device_task_id && name !== triValue(task.platform_run_id) ? name
    : matched ? routeDescription(matched.summary?.route) + '任务' : '';
}

export function matchDeviceTask(task, records, trace, deviceId) {
  const id = triValue(task.platform_run_id);
  const origin = triValue(task.origin);
  const byTask = task.device_task_id
    ? records.filter(row => (row.taskId ?? row.deviceTaskId ?? row.device_task_id) === task.device_task_id) : [];
  const byRun = id ? records.filter(row => (row.platformRunId ?? row.run_id) === id) : [];
  const matches = byTask.length ? byTask : byRun;
  const matched = matches.length === 1 ? matches[0] : undefined;
  trace?.('device_task_match', { deviceId, deviceTaskId: task.device_task_id, platformRunId: id,
    status: matched ? 'matched' : 'unmatched', origin });
  if (!matched && (origin === 'platform' || triValue(task.source_id) === 'inspection-agent')) {
    trace?.('device_reconciliation_warning', { deviceId, platformRunId: id, deviceTaskId: task.device_task_id, reason: 'platform_task_missing' });
  }
  return matched;
}

async function deviceRecords(context, deviceId, ids) {
  const rows = await context.once(`matches:${deviceId}:${ids.join(',')}`, () => Promise.all([
    context.tools.readDeviceTaskMatches?.(deviceId, ids) ?? (context.session.tasks ?? [])
      .filter(t => (t.deviceId ?? context.session.deviceId) === deviceId).map(t => ({ ...t, platformRunId: t.platformRunId ?? t.id })),
    context.tools.readScheduleTaskMatches?.(deviceId, ids) ?? []
  ]));
  return rows.flat();
}

export async function currentDeviceTask(context, device) {
  const snapshot = await readSnapshot(context, device.id);
  if (!snapshot.reachable) {
    context.trace?.('device_task_match', { deviceId: device.id, status: 'not_checked', reason: 'unreachable' });
    return { snapshot, status: 'device_unavailable', label: device.name, text: deviceUnavailable(snapshot, context) };
  }
  const task = triValue(snapshot.current_task);
  const queue = triValue(snapshot.pending_tasks) ?? [];
  const ids = [...new Set([task, ...queue].flatMap(item => [item?.device_task_id, triValue(item?.platform_run_id)].filter(Boolean)))].sort();
  let records = [], recordsAvailable = true;
  try { records = await deviceRecords(context, device.id, ids); }
  catch (error) {
    recordsAvailable = false;
    context.trace?.('device_reconciliation_warning', { deviceId: device.id, reason: 'platform_records_unavailable', code: error.code ?? error.name });
  }
  const match = item => recordsAvailable ? matchDeviceTask(item, records, context.trace, device.id) : undefined;
  const matched = task && match(task);
  const state = triValue(snapshot.state);
  const statusPrefix = state === 'returning' || state === 'charging' ? `${deviceState(snapshot)}。` : '';
  const queued = queue.map(item => ({ item, matched: match(item) }));
  const pending = records.filter(row => row.schedule ? row.status === 'dispatched' : ['accepted', 'queued'].includes(row.status));
  let note = '';
  if (state === 'idle' && snapshot.pending_tasks.kind === 'absent' && pending.length) {
    note = `设备当前没有待执行任务，但本平台有 ${pending.length} 个已下发任务未在设备上找到，请核对设备记录`;
    context.trace?.('device_reconciliation_warning', { deviceId: device.id, reason: 'pending_queue_mismatch', records: pending.map(row => row.platformRunId ?? row.id) });
  } else if (queue.length) {
    const descriptions = queued.map(({ item, matched: record }) => `${taskName(item, record) || '待执行任务'}${record ? '（本平台已下发）' : ''}`);
    const confirmed = queued.filter(entry => entry.matched).length;
    note = state === 'idle' && confirmed === queue.length
      ? `本平台有 ${confirmed} 个已下发、待执行的任务（设备已确认）：${descriptions.join('、')}`
      : `设备回报 ${queue.length} 个待执行任务：${descriptions.join('、')}`;
  }
  if (!task) {
    context.trace?.('device_task_match', { deviceId: device.id, status: 'not_checked', reason: snapshot.current_task.kind });
    const idle = state === 'idle' && snapshot.current_task.kind === 'absent';
    const text = idle ? '当前空闲，没有进行中的任务' : `${statusPrefix}设备没有提供当前任务信息，无法确认`;
    return { snapshot, status: idle ? 'none_current' : 'ok', label: device.name, text: [text, note].filter(Boolean).join('。'),
      identifiers: queue.flatMap(item => [item.device_task_id, triValue(item.platform_run_id)]) };
  }
  const origin = triValue(task.origin);
  const source = matched ? matched.schedule ? '本平台定时任务' : '本平台任务' : origin === 'external' ? '外部任务'
    : recordsAvailable ? '任务（本平台没有对应记录）' : '任务（平台记录暂不可核对）';
  const name = taskName(task, matched);
  const description = `${device.name}${statusPrefix ? ` · ${deviceState(snapshot)} · ` : state === 'busy' ? '正在执行' : '当前任务：'}${source}${name ? `「${name}」` : ''}`;
  return { snapshot, task, matched, status: 'ok', label: description, text: note, identifiers: [task.device_task_id, triValue(task.platform_run_id),
    ...queue.flatMap(item => [item.device_task_id, triValue(item.platform_run_id)])] };
}

export async function deviceCurrentResults(context, attributes) {
  return Promise.all(context.devices.map(async device => {
    const current = await context.once(`current:${device.id}`, () => currentDeviceTask(context, device));
    const { task, matched } = current;
    const values = [];
    if (task) for (const attribute of attributes) {
      const read = currentTaskAttributes[attribute];
      if (read) values.push({ attribute, label: read.label, value: read.value(task, matched, context, device.id) });
    }
    if (current.text) values.push({ attribute: 'device_state', label: '', value: current.text });
    return { status: current.status, subject_label: current.label, values, identifiers: current.identifiers ?? [],
      ...(current.snapshot.lastKnown && { as_of: current.snapshot.lastKnown.fetched_at }) };
  }));
}

export const currentTaskAttributes = {
  status: { label: '状态', value: task => taskStates[triValue(task.status)] ? `${taskStates[triValue(task.status)]}（设备回报）` : '设备未提供状态' },
  progress: { label: '进度', value: task => triValue(task.progress) !== undefined ? `${triValue(task.progress)}%（设备回报）` : '设备未提供进度' },
  priority: { label: '优先级', value(task, matched, context, deviceId) {
    const live = triValue(task.priority), saved = matched?.summary?.prioritySnapshot?.priority ?? matched?.command?.priority;
    if (live && saved && live !== saved) context.trace?.('device_reconciliation_warning', { deviceId, reason: 'priority_mismatch',
      platformRunId: triValue(task.platform_run_id), devicePriority: live, platformPriority: saved });
    if (live) return `${priorityLabels[live]}（设备回报）`;
    return priorityLabels[saved] ? `${priorityLabels[saved]}（平台下发时设定）` : '设备未提供优先级';
  } },
  name: { label: '任务名称', value: (task, matched) => taskName(task, matched) || '设备正在执行的任务' },
  route: { label: '路线', value: (task, matched) => {
    const points = triValue(task.route_points);
    if (points?.length) return `${points.map(point => point.name).join(' → ')}（设备回报）`;
    const saved = matched?.summary?.points;
    return saved?.length ? `${routeDescription(matched.summary.route)}：${saved.map(point => point.name).join(' → ')}（平台下发时的记录）` : '设备未提供路线信息';
  } },
  detection_items: { label: '检测项', value: (task, matched, context) => {
    const list = (points, source) => points?.filter(point => point.skill || point.detection).map(point =>
      `${point.name}：${point.skill ?? context.catalog.detections[point.detection] ?? point.detection}`).join('；') + (points?.some(p => p.skill || p.detection) ? `（${source}）` : '');
    return list(triValue(task.route_points) ?? [], '设备回报') || list(matched?.summary?.points ?? [], '平台下发时的记录') || '设备未提供检测项';
  } },
  started_at: { label: '开始时间', value: (task, _matched, context) => {
    const value = queryTime(triValue(task.started_at), context.zone, context.now);
    return value ? `${value}（设备回报）` : '设备未提供开始时间';
  } },
  device: { label: '执行设备', value: (_task, _matched, context, id) => context.catalog.devices.find(device => device.id === id)?.name ?? '当前设备' }
};

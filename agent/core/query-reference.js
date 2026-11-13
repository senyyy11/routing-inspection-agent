import { taskLabels, terminalTask } from './task-state.js';

export const scheduleStates = { active: '已启用', updating: '待生效', paused: '已暂停', expired: '已过期', deleted: '已删除' };

export function routeDescription(route) {
  if (!route?.selectors?.length) return '巡检';
  const sources = route.selectors.map(({ mode, filters }) => {
    const range = [filters?.area?.join('、'), filters?.detection?.join('、')].filter(Boolean).join(' ');
    if (mode === 'default_route') return range ? `默认路线（${range}）` : '默认路线';
    if (mode === 'all') return `${range}${filters?.detection?.length ? '点位' : '全部点位'}`;
    return '指定点位';
  });
  return sources.join(' → ');
}

export function queryTime(value, zone = 'Asia/Shanghai', now = Date.now(), timeOnly = false) {
  if (value == null || !Number.isFinite(+new Date(value))) return '';
  const date = new Date(value);
  const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  if (timeOnly) return clock.format(date);
  const day = new Intl.DateTimeFormat('zh-CN', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return `${day.format(date) === day.format(now) ? '今天' : day.format(date)} ${clock.format(date)}`;
}

function label(item, context) {
  if (item.kind === 'schedule') return `${item.config.timing.label}的定时巡检（${scheduleStates[item.state] ?? '状态未记录'}）`;
  const draft = item.kind === 'submit';
  const date = queryTime(item.createdAt, context.zone, context.now);
  const route = routeDescription(draft ? item.draft?.route ?? item.details?.route : item.summary?.route);
  const state = draft ? (item.expiresAt <= context.now ? '已过期' : item.state === 'proposed' ? '待确认' : '已关闭')
    : taskLabels[item.status] ?? '状态未记录';
  return `${date ? `${date} 创建的` : ''}${route === '巡检' ? route : `${route}巡检`}（${state}）`;
}

function options(items, context) {
  const labels = items.map(item => label(item, context));
  const minutes = items.map((item, index) => queryTime(item.createdAt ?? item.created_at, context.zone, context.now) || labels[index]);
  const totals = new Map(), sequence = new Map();
  for (const value of minutes) totals.set(value, (totals.get(value) ?? 0) + 1);
  return items.map((item, index) => {
    const minute = minutes[index];
    sequence.set(minute, (sequence.get(minute) ?? 0) + 1);
    return { item, label: totals.get(minute) > 1 ? `${labels[index]} · 第 ${sequence.get(minute)} 条` : labels[index] };
  });
}

// Resolve references before selecting any reader. Only a UI selection can use an internal ID.
export function resolveQueryRef(query, { session, tasks, schedules = [], devices, now, zone, legacy, draftHistory = [] }) {
  const context = { now, zone };
  const { subject, ref } = query;
  const deviceIds = new Set(devices.map(device => device.id));
  const pending = session.pending?.kind === 'submit' ? session.pending : null;
  const drafts = [...new Map([...draftHistory, pending].filter(Boolean).map(item => [item.id, item])).values()];
  const activeDraft = pending?.state === 'proposed' && pending.expiresAt > now ? pending : null;
  const local = tasks.filter(task => (!task.chatId || task.chatId === session.id) && task.taskId);
  const scoped = items => items.filter(item => deviceIds.has(item.deviceId ?? session.deviceId));
  const newest = items => [...items].sort((a, b) => +new Date(b.createdAt ?? b.created_at ?? 0) - +new Date(a.createdAt ?? a.created_at ?? 0)
    || Number(a.kind === 'submit') - Number(b.kind === 'submit'));
  const list = newest(subject === 'draft' ? drafts : subject === 'schedule' ? schedules.map(rule => ({ ...rule, kind: 'schedule' }))
    : query.device_scope ? scoped(local) : local);
  if (subject === 'schedule' && ref.kind === 'none' && query.attributes.every(item => item === 'list')) return { status: 'ok', label: '定时规则' };
  const base = { task: '任务', draft: '待确认任务', schedule: '定时规则' }[subject];
  const selected = items => {
    const choices = options(items, context);
    return choices.length === 1 ? { status: 'ok', ...choices[0] } : { status: 'need_clarification', label: base, choices };
  };
  if (ref.kind === 'current') {
    const current = subject === 'draft' ? (activeDraft ? [activeDraft] : [])
      : subject === 'schedule' ? list.filter(rule => ['active', 'updating'].includes(rule.state)) : [];
    return current.length ? selected(current) : { status: 'none_current', label: subject === 'draft' ? '待确认的任务' : subject === 'task' ? '进行中的任务' : '启用的定时规则' };
  }
  if (ref.kind === 'id') {
    const found = subject === 'task' && legacy?.currentChoice
      ? scoped(tasks).find(item => item.id === ref.value && item.taskId && !terminalTask(item.status))
      : list.find(item => item.id === ref.value) ?? (subject === 'task' ? drafts.find(item => item.id === ref.value) : null);
    return found ? selected([found]) : { status: 'not_found', label: base };
  }
  if (ref.kind === 'last') {
    const recent = newest(subject === 'task' ? [...list, ...drafts] : list)[0];
    return recent ? selected([recent]) : { status: 'not_found', label: base };
  }
  if (ref.kind === 'named') {
    const value = ref.value.trim().replace(/(?:那[个条次]|这个|的任务)$/u, '').trim();
    const candidates = subject === 'task' ? newest([...list, ...drafts]) : list;
    const found = value ? candidates.filter(item => [label(item, context), item.taskId, item.kind === 'schedule' && item.id, item.summary?.device,
      ...(item.summary?.points ?? item.details?.points ?? []).map(point => point.name ?? point)].some(text => typeof text === 'string' && text.includes(value))) : [];
    return found.length ? selected(found) : { status: 'not_found', label: base };
  }
  return { status: 'need_clarification', label: base, choices: options(subject === 'task' ? newest([...list, ...drafts]) : list, context) };
}

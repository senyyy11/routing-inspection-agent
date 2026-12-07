import { useEffect, useState } from 'react';
import { ScheduleSummary } from './schedule-panel.jsx';
import { RouteStops, formatGlobalDetections } from './route-stops.jsx';
import { taskLabels, terminalTask } from '../agent/task-state.js';
import { priorityLabel } from '../agent/inspection-skill.js';

export function taskTitle(task) {
  return task.summary?.points?.map(point => point.name).join(' → ') || `任务 ${task.taskId ?? '待核实'}`;
}

export function timelineWithCurrentCards(messages) {
  const latestCards = new Map();
  const selectedFallbacks = new Map(messages.filter(message => message.selectedFallback).map(message => [message.selectedFallback.id, message.selectedFallback]));
  for (const { card } of messages) {
    if (card?.groupId) latestCards.set(card.groupId, card);
  }
  return messages.map(original => {
    const message = original.fallback && selectedFallbacks.has(original.fallback.id) ? { ...original, selectedFallback: selectedFallbacks.get(original.fallback.id) } : original;
    const groupId = message.card?.groupId;
    if (!groupId) return message;
    const card = latestCards.get(groupId);
    latestCards.delete(groupId);
    return { ...message, card };
  });
}

export function ProposalCard({ card, current, disabled, targetEnded, onChoice, onAction }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!current) return;
    setNow(Date.now());
    const timer = setInterval(() => {
      const time = Date.now();
      setNow(time);
      if (time >= card.expiresAt) clearInterval(timer);
    }, 250);
    return () => clearInterval(timer);
  }, [card.expiresAt, current]);
  const seconds = Math.max(0, Math.ceil((card.expiresAt - now) / 1000));
  const active = current && seconds > 0;
  const details = card.details;
  const title = card.kind === 'schedule' ? '定时规则确认' : card.kind === 'cancel' ? '确认取消任务' : '巡检任务确认';
  const route = card.kind !== 'cancel' && <RouteStops details={details} disabled={disabled} onReplace={active
    ? (index, item) => onAction(`将第 ${index + 1} 站换成${item.name}`, { type: 'replace_location', id: card.id, index, pointId: item.point_id })
    : undefined} />;
  return <section className={route ? 'proposal-card proposal-card--route' : 'proposal-card'} aria-label={title}>
    <header><strong>{title}</strong><span>{active ? `${seconds} 秒内确认` : current ? '已过期' : '已关闭'}</span></header>
    {card.crossDeviceHint && <p className="cross-device-hint" role="note">{card.crossDeviceHint}</p>}
    {card.kind === 'schedule' ? <ScheduleSummary details={details} route={route} /> : <>
      {route}
      <dl>
        <dt>设备</dt><dd>{details.device}</dd>
        {card.kind === 'cancel' ? <><dt>任务编号</dt><dd>{card.taskId}</dd>
          {details.points?.length > 0 && <><dt>目的地</dt><dd>{details.points.map(point => point.name).join(' → ')}</dd></>}</> : <>
          <dt>全局任务</dt><dd>{formatGlobalDetections(details)}</dd>
          <dt>执行时间</dt><dd>{details.time}</dd>
          <dt>预计时长</dt><dd>{details.duration ?? '设备未提供'}</dd>
          <dt>参数</dt><dd>{details.count} 次 · {details.prioritySnapshot
            ? priorityLabel(details.prioritySnapshot.priority, details.prioritySnapshot.priority_source) : details.priority}</dd>
          {card.device_state_at_confirm?.taskId && <><dt>正在运行</dt><dd>任务 {card.device_state_at_confirm.taskId}</dd></>}
        </>}
      </dl>
    </>}
    {card.hint && <p className="proposal-hint">{card.hint}</p>}
    {card.kind !== 'schedule' && details.notices?.map((notice, index) => <p className="proposal-hint" key={index}>{notice.text}</p>)}
    {active && <footer>
      {card.options?.map(option => <button key={option.choice} disabled={disabled}
        className={option.danger ? 'danger' : option.primary ? 'accent' : undefined}
        onClick={() => onChoice(card, option.choice, option.label)}>{option.label}</button>)}
      {card.device_state_at_confirm?.state === 'unavailable' &&
        <button disabled={disabled} onClick={() => onChoice(card, 'refresh', '重新检查设备状态')}>重新检查</button>}
      {card.kind === 'cancel' && <button className="accent" disabled={disabled || targetEnded}
        onClick={() => onChoice(card, 'cancel', '确认取消任务')}>{targetEnded ? '任务已结束' : '确认取消'}</button>}
      {card.kind === 'schedule' && <button className="accent" disabled={disabled}
        onClick={() => onChoice(card, 'activate_schedule', '确认定时规则')}>{card.crossDeviceHint ? `确认下发给${details.device}` : '确认规则'}</button>}
      <button disabled={disabled} onClick={() => onChoice(card, 'dismiss', '取消本次下发')}>
        {card.mayPreempt ? '取消本次下发' : '取消'}</button>
      {card.kind === 'submit' && !card.mayPreempt &&
        <button disabled={disabled} onClick={() => onChoice(card, 'edit', '修改参数')}>修改参数</button>}
    </footer>}
  </section>;
}

export function TaskChoices({ choices, taskById, disabled, onAction }) {
  return <section className="proposal-card task-choices" aria-label="选择任务">
    <header><strong>选择任务</strong></header>
    <footer>{choices.items.map(item => {
      const task = taskById.get(item.id) ?? item;
      return <button key={item.id} disabled={disabled || (choices.intent === 'cancel' && terminalTask(task.status))}
        onClick={() => onAction('选择任务 ' + task.taskId, { type: choices.intent === 'cancel' ? 'cancel_request' : 'task_result',
          intent: choices.intent, taskId: item.id, ...(choices.limit && { limit: choices.limit }) })}>
        {task.summary?.device && `${task.summary.device} · `}{taskTitle(task)} · {task.taskId} · {taskLabels[task.status] ?? '待核实'}</button>;
    })}
      {choices.deviceCurrent && <button disabled={disabled}
        onClick={() => onAction('核对设备正在运行的任务', { type: 'cancel_device_current', deviceId: choices.deviceCurrentId })}>
        核对设备正在运行的任务</button>}
    </footer>
  </section>;
}

export function TaskStateCard({ task, disabled, onAction }) {
  return <section className="proposal-card task-state-card" aria-label={`任务 ${task.taskId ?? '待核实'}`}>
    <header><strong>{taskTitle(task)}</strong><span role="status">{taskLabels[task.status] ?? '待核实'}</span></header>
    {task.taskId && <small>{task.summary?.device && `${task.summary.device} · `}任务 {task.taskId}</small>}
    {(task.cancelState || task.reason) && <p className="proposal-hint" role="status">
      {task.cancelState === 'pending' ? '设备已接收取消请求，等待最终结果。' : task.cancelState === 'unknown'
        ? '取消结果待核实。' : task.reason}</p>}
    {task.taskId && !disabled && <footer>
      {Object.entries({ status: '进度', alarms: '告警', images: '图片' }).map(([intent, label]) =>
        <button key={intent} onClick={() => onAction(`查询任务 ${task.taskId} ${label}`, { type: 'task_result', intent, taskId: task.id })}>{label}</button>)}
      {!terminalTask(task.status) && <button onClick={() => onAction('申请取消任务 ' + task.taskId,
        { type: 'cancel_request', taskId: task.id })}>取消任务</button>}
    </footer>}
  </section>;
}

export function SlotChoices({ options, taskDraft, pendingRouteEditId, conversationDeviceId, disabled, onAction }) {
  const valid = action => action.draft_id === (taskDraft?.draft_id ?? null)
    && (action.type === 'route_edit_choice' ? action.pending_edit_id === pendingRouteEditId
      : action.type === 'cancel_change' ? Boolean(taskDraft?.pending_change)
        : action.target_device === (taskDraft ? taskDraft.slots.target_device.value?.id ?? null : conversationDeviceId));
  const active = options.some(({ action }) => valid(action));
  return <section className="proposal-card task-choices" aria-label="补充任务信息">
    {!active ? <small>已过期</small> : <footer>{options.map(({ label, action }, index) =>
      <button type="button" key={index} disabled={disabled || !valid(action)} onClick={() => onAction(label, action)}>{label}</button>)}</footer>}
  </section>;
}

export function FallbackChoices({ message, fallback, disabled, onAction }) {
  const choice = message.fallback;
  const active = fallback?.id === choice.id && !fallback.selected && !fallback.resolved;
  const chosen = message.selectedFallback;
  const selected = chosen?.id === choice.id ? chosen.label : fallback?.id === choice.id
    ? typeof fallback.selected === 'string' ? fallback.selected : fallback.selected?.label ?? fallback.selected_label : null;
  return <section className="proposal-card task-choices" aria-label="请选择下一步">
    {!active ? <small>{selected ? `已选择：${selected}` : '已过期'}</small> : <footer>
      {choice.options.map(({ label, action }) => <button key={label} type="button" disabled={disabled}
        onClick={() => onAction(label, action)}>{label}</button>)}
    </footer>}
  </section>;
}

import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Virtuoso } from 'react-virtuoso';
import { parseEvents } from './stream.js';
import { TaskPanel } from './task-panel.jsx';
import { SchedulePanel, ScheduleSummary } from './schedule-panel.jsx';
import { RouteStops } from './route-stops.jsx';
import { useTaskFeed } from './task-feed.js';
import { taskLabels, terminalTask } from '../core/task-state.js';
import { priorityLabel } from '../core/inspection-skill.js';

const icons = {
  plus: 'M12 5v14M5 12h14',
  arrow: 'M12 19V5m-6 6 6-6 6 6',
  menu: 'M4 6h16M4 12h16M4 18h16',
  clock: 'M12 8v5l3 2M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z',
  activity: 'M3 12h4l3-7 4 14 3-7h4',
  map: 'm3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3V6Zm6-3v15m6-12v15',
  image: 'M3 5h18v14H3V5Zm0 11 5-5 4 4 2-2 7 6m-6-10h.01',
  chat: 'M20 11.5a7.5 7.5 0 0 1-7.5 7.5h-8L6 15.5a7.5 7.5 0 1 1 14-4Z',
  trash: 'M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5',
  panel: 'M4 4h16v16H4zM10 4v16'
};
function Icon({ name, size = 18 }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>;
}

async function json(url, body) {
  const response = await fetch(url, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? '请求失败。');
  return data;
}

const suggestions = [
  ['map', '巡检默认路线', { type: 'default_route' }],
  ['activity', '查看设备状态', { type: 'device_status' }],
  ['clock', '选择巡检区域', null],
  ['image', '查看任务结果', null]
];

function ProposalCard({ card, current, disabled, targetEnded, onChoice, onAction }) {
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
    {card.kind === 'schedule' ? <ScheduleSummary details={details} route={route} /> : <>
      {route}
      <dl>
        <dt>设备</dt><dd>{details.device}</dd>
        {card.kind === 'cancel' ? <><dt>任务编号</dt><dd>{card.taskId}</dd>
          {details.points?.length > 0 && <><dt>目的地</dt><dd>{details.points.map(point => point.name).join(' → ')}</dd></>}</> : <>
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
        onClick={() => onChoice(card, 'activate_schedule', '确认定时规则')}>确认规则</button>}
      <button disabled={disabled} onClick={() => onChoice(card, 'dismiss', '取消本次下发')}>
        {card.mayPreempt ? '取消本次下发' : '取消'}</button>
      {card.kind === 'submit' && !card.mayPreempt &&
        <button disabled={disabled} onClick={() => onChoice(card, 'edit', '修改参数')}>修改参数</button>}
    </footer>}
  </section>;
}

function timelineWithCurrentCards(messages) {
  const latestCards = new Map();
  for (const { card } of messages) {
    if (card?.groupId) latestCards.set(card.groupId, card);
  }
  return messages.map(message => {
    const groupId = message.card?.groupId;
    if (!groupId) return message;
    const card = latestCards.get(groupId);
    latestCards.delete(groupId);
    return { ...message, card };
  });
}

function taskTitle(task) {
  return task.summary?.points?.map(point => point.name).join(' → ') || `任务 ${task.taskId ?? '待核实'}`;
}

function TaskChoices({ choices, taskById, disabled, onAction }) {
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

function TaskStateCard({ task, disabled, onAction }) {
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

function Message({ message, pendingId, locationChoiceId, disabled, archived, taskById, taskByDeviceId, onChoice, onAction, onScope }) {
  const user = message.role === 'user';
  const task = taskById.get(message.dispatch?.id) ?? taskByDeviceId.get(`${message.dispatch?.deviceId}/${message.dispatch?.taskId}`);
  const target = taskById.get(message.card?.localTaskId);
  return <article className={'message ' + (user ? 'user-message' : 'assistant-message')} data-message-role={message.role}>
    {!user && <span className="reply-mark" aria-hidden="true">✳</span>}
    <div className="message-content">
      {message.kind === 'chat' && <small>模型回复</small>}
      <div className="message-text">{message.text || <span className="working">{message.stage ?? '正在处理'}</span>}
        {message.streaming && message.text && <span className="caret" aria-hidden="true" />}
      </div>
      {message.card && <ProposalCard card={message.card} current={message.card.id === pendingId}
        disabled={disabled} targetEnded={terminalTask(target?.status)} onChoice={onChoice} onAction={onAction} />}
      {message.scopeOptions?.length > 0 && !archived && <div className="route-alternatives">
        <button type="button" disabled={disabled} onClick={() => onScope('')}>取消区域限制</button>
        {message.scopeOptions.map(name => <button type="button" key={name} disabled={disabled} onClick={() => onScope(name)}>切换到{name}</button>)}
      </div>}
      {message.locationChoice?.id === locationChoiceId && locationChoiceId && !archived &&
        <section className="proposal-card task-choices" aria-label="选择巡检点位"><footer>
          {message.locationChoice.candidates.map(point => <button key={point.point_id} type="button" disabled={disabled}
            onClick={() => onAction(`选择${point.name}`, { type: 'choose_location', id: locationChoiceId, pointId: point.point_id })}>
            {point.name}（{point.region}）</button>)}
        </footer></section>}
      {message.taskChoices && <TaskChoices choices={message.taskChoices} taskById={taskById}
        disabled={disabled || archived} onAction={onAction} />}
      {message.queryOptions?.length > 0 && !archived && <section className="proposal-card task-choices" aria-label="选择查询对象"><footer>
        {message.queryOptions.map(({ label, ...option }, index) => <button type="button" key={index} disabled={disabled}
          onClick={() => onAction(`查询${label}`, { ...option, type: 'query_selection' })}>{label}</button>)}
      </footer></section>}
      {task && <TaskStateCard task={task} disabled={disabled || archived} onAction={onAction} />}
      {message.images?.filter(image => /^https?:\/\/|^data:image\/svg\+xml,/.test(image.url)).map((image, index) =>
        <img key={index} src={image.url} alt={image.label ?? '巡检图片'} loading="lazy" />)}
    </div>
  </article>;
}

function Thread({ selection, device, catalog, modelName, disabled, onUpdate, onBusy, onTaskChange }) {
  const [session, setSession] = useState(null);
  const [history, setHistory] = useState({ items: [], first: 1000000000, before: null });
  const [draft, setDraft] = useState('');
  const [area, setArea] = useState('');
  const [areaOpen, setAreaOpen] = useState(false);
  const [loading, setLoading] = useState(Boolean(selection.id));
  const [paging, setPaging] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [atBottom, setAtBottom] = useState(true);
  const bottom = useRef(true);
  const list = useRef(null);
  const composer = useRef(null);
  const turn = useRef(0);
  const busy = useRef(false);
  const pageBusy = useRef(false);
  const chatId = session?.id ?? selection.id;
  const taskFeed = useTaskFeed(chatId);
  const historyCount = history.items.length;
  const path = id => '/api/chats/' + id;

  function restore(data) {
    setSession(data.session);
    taskFeed.applySnapshot(data.session.taskVersion, data.session.tasks);
    setHistory({ items: data.messages, first: 1000000000, before: data.before });
  }

  useEffect(() => {
    if (!selection.id) return;
    let current = true;
    json(path(selection.id) + '?resetQueryFocus=1').then(data => {
      if (current) restore(data);
    }).catch(err => { if (current) setError(err.message); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [selection.id]);

  useEffect(() => {
    if (taskFeed.version !== null && chatId) onTaskChange(chatId, taskFeed.tasks);
  }, [chatId, taskFeed.version]);

  async function loadOlder() {
    if (!session || !history.before || pageBusy.current) return;
    pageBusy.current = true;
    setPaging(true);
    try {
      const data = await json(path(session.id) + '?before=' + history.before);
      setHistory(previous => ({ items: [...data.messages, ...previous.items],
        first: previous.first - data.messages.length, before: data.before }));
    } catch (err) { setError(err.message); }
    finally { setPaging(false); pageBusy.current = false; }
  }

  async function send(value, action) {
    const text = value.trim();
    if (!text || disabled || busy.current || loading || session?.archivedAt) return;
    busy.current = true;
    setSending(true);
    onBusy(true);
    setError('');
    let active = session;
    const key = 'turn-' + ++turn.current;
    const patchReply = fn => setHistory(previous => ({ ...previous,
      items: previous.items.map(item => item.clientKey === key ? fn(item) : item) }));
    try {
      if (!active) {
        active = await json('/api/chats', { deviceId: device.id });
        setSession(active);
      }
      setHistory(previous => ({ ...previous, items: [
        ...previous.items,
        { clientKey: key + '-user', role: 'user', text },
        { clientKey: key, role: 'assistant', text: '', streaming: true }
      ] }));
      setDraft('');
      const response = await fetch(path(active.id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ ...(action ? { action } : { text }), turnId: crypto.randomUUID(), ui_scope_area: area || null })
      });
      if (!response.ok) throw new Error((await response.json()).error ?? '请求失败。');
      let completed = false;
      for await (const { type, data } of parseEvents(response.body)) {
        if (type === 'stage') patchReply(item => ({ ...item, stage: data.text }));
        if (type === 'model_reply') patchReply(item => ({ ...item, kind: 'chat' }));
        if (type === 'delta') {
          patchReply(item => ({ ...item, text: item.text + data.text }));
          if (bottom.current) requestAnimationFrame(() => { if (bottom.current) list.current?.autoscrollToBottom(); });
        }
        if (type === 'error') throw new Error(data.text);
        if (type === 'done') {
          completed = true;
          setSession(data.session);
          taskFeed.applySnapshot(data.session.taskVersion, data.session.tasks);
          setHistory(previous => ({ ...previous, items: previous.items.map(item => {
            if (item.clientKey === key) return { ...data.reply, id: data.assistantMessageId, clientKey: key, role: 'assistant' };
            if (item.clientKey === key + '-user') return { ...item, id: data.userMessageId };
            return item;
          }) }));
          if (bottom.current) requestAnimationFrame(() => { if (bottom.current) list.current?.autoscrollToBottom(); });
        }
      }
      if (!completed) throw new Error('连接已中断，请重新查看会话记录。');
    } catch (err) {
      setError(err.message);
      if (active) {
        try { restore(await json(path(active.id))); }
        catch { patchReply(item => ({ ...item, streaming: false, text: item.text || '回复暂不可用。' })); }
      }
    } finally {
      busy.current = false;
      setSending(false);
      onBusy(false);
      if (active) onUpdate(active.id);
    }
  }

  const areas = [...new Set(catalog.points.map(point => point.area))];
  const phase = taskFeed.tasks.some(task => task.status === 'dispatch_unknown')
    || (!taskFeed.tasks.length && session?.phase === 'dispatch_unknown') ? 'dispatch_unknown' : 'draft';
  const canChooseArea = phase === 'draft';
  const archived = Boolean(session?.archivedAt);
  const taskById = new Map(taskFeed.tasks.map(task => [task.id, task]));
  const taskByDeviceId = new Map(taskFeed.tasks.filter(task => task.taskId).map(task => [`${task.deviceId}/${task.taskId}`, task]));
  const unfinished = taskFeed.tasks.filter(task => !terminalTask(task.status)).length;
  const pending = !archived && session?.pending?.state === 'proposed' ? session.pending : null;
  const canRetry = !session?.operation?.abandoned && !pending
    && session?.operation?.draftVersion === (session?.draftVersion ?? 0)
    && ['cancel_not_confirmed', 'submit_failed', 'cancelling_previous', 'submitting_new'].includes(session?.operation?.state);
  async function choose(card, choice, label) {
    await send(label, { type: 'confirm', choice, id: card.id });
    if (choice === 'edit') composer.current?.focus();
  }
  const empty = !loading && !historyCount;
  return <>
    <div className="thread-info">
      <span className="device-tag"><span className="device-dot" />{device.name}</span>
      <span className="phase">本平台任务：{taskFeed.tasks.length} 项</span>
      {phase === 'dispatch_unknown' && <span className="phase">下发回执待核实</span>}
      {archived && <span className="phase">已归档</span>}
      {taskFeed.reconnecting && <span className="phase" role="status">正在重连任务状态</span>}
      {!archived && !empty && <button type="button" className="quiet" disabled={disabled || sending || loading}
        onClick={() => send('查看设备状态', { type: 'device_status' })}>查看设备状态</button>}
    </div>
    {loading ? <div className="loader">正在读取会话…</div> : empty && archived
      ? <div className="loader">没有历史消息</div> : empty ? <div className="welcome">
      <span className="welcome-mark" aria-hidden="true">✳</span>
      <p className="eyebrow">巡检工作台</p>
      <h1>今天想巡检哪里？</h1>
      <p className="welcome-copy">为 {device.name} 发起任务，或查询设备状态。</p>
      <div className="suggestions">{suggestions.map(([icon, label, action]) =>
        <button key={label} className="suggestion" onClick={() => {
          if (action) send(action.type === 'default_route' ? '使用默认巡检路线' : label, action);
          else if (icon === 'clock') setAreaOpen(true);
          else setError('请从左侧打开已有任务会话，再查询检测结果、告警或图片。');
        }}><Icon name={icon} /><span>{label}</span><span className="suggestion-arrow">↗</span></button>
      )}</div>
    </div> : <div className="history-wrap">
      {history.before && <button className="older" disabled={paging} onClick={loadOlder}>{paging ? '正在加载…' : '加载更早的消息'}</button>}
      <Virtuoso ref={list} className="history" data={timelineWithCurrentCards(history.items)} firstItemIndex={history.first}
        initialTopMostItemIndex={historyCount - 1}
        computeItemKey={(_index, item) => item.clientKey ?? item.id}
        atBottomStateChange={value => { bottom.current = value; setAtBottom(value); }}
        followOutput={isAtBottom => isAtBottom ? 'auto' : false}
        increaseViewportBy={180}
        itemContent={(_index, item) => <Message message={item} pendingId={pending?.id} archived={archived}
          locationChoiceId={session?.locationChoice?.id} onScope={setArea}
          taskById={taskById} taskByDeviceId={taskByDeviceId} disabled={disabled || sending} onChoice={choose} onAction={send} />} />
      {!atBottom && <button className="latest" onClick={() => list.current?.scrollToIndex({ index: 'LAST', align: 'end' })}>↓ 最新消息</button>}
    </div>}
    <div className="composer-zone">
      {error && <div className="notice" role="status">{error}<button aria-label="关闭提示" onClick={() => setError('')}>×</button></div>}
      {!archived && <form className="composer" onSubmit={event => { event.preventDefault(); send(draft); }}>
        <textarea ref={composer} value={draft} onChange={event => setDraft(event.target.value)} rows={2} maxLength={1000}
          aria-label="消息" placeholder="给巡检助手发消息…"
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              send(draft);
            }
          }} />
        <div className="composer-actions">
          {!empty && phase === 'draft' && <button type="button" className="quiet" disabled={disabled || sending}
            onClick={() => send('使用默认巡检路线', { type: 'default_route' })}>默认路线</button>}
          {canChooseArea && <button type="button" className="quiet" aria-expanded={areaOpen} onClick={() => setAreaOpen(!areaOpen)}><Icon name="map" size={16} />{area || '选择区域'}</button>}
          {phase === 'draft' && session && Object.keys(session.draft).length > 0 &&
            <button type="button" className="quiet" disabled={disabled || sending}
              onClick={() => send('核对当前草稿', { type: 'review_draft' })}>{canRetry ? '重新核对并重试' : '核对草稿'}</button>}
          {phase === 'draft' && canRetry && <button type="button" className="quiet" disabled={disabled || sending}
            onClick={() => send('放弃本次下发', { type: 'abandon_operation', id: session.operation.confirmationId })}>放弃本次下发</button>}
          {unfinished > 0 && <button type="button" className="quiet" disabled={disabled || sending}
            onClick={() => send('选择要取消的任务', { type: 'cancel_request' })}>取消任务</button>}
          <small className="composer-model" title={modelName ?? '未配置模型'}>{modelName ?? '未配置模型'}</small>
          <button type="submit" className="send" aria-label="发送" disabled={disabled || sending || loading || !draft.trim()}><Icon name="arrow" size={20} /></button>
        </div>
        {canChooseArea && areaOpen && <div className="area-picker">
          <select aria-label="点位名称限定区域" value={area} onChange={event => setArea(event.target.value)}>
            <option value="">不限区域</option>
            {areas.map(name => <option key={name}>{name}</option>)}
          </select>
          <button type="button" onClick={() => setAreaOpen(false)}>完成</button>
        </div>}
      </form>}
      <p className="footnote">{archived ? '已归档 · 历史记录' : sending ? '正在处理请求…' : '本地模拟环境 · 设备回执以对话中的记录为准'}</p>
    </div>
  </>;
}

function DeleteChatDialog({ chat, error, busy, onCancel, onConfirm }) {
  const dialogRef = useRef(null);
  const cancelRef = useRef(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    dialog.showModal();
    cancelRef.current.focus();
    return () => dialog.close();
  }, []);

  return <dialog ref={dialogRef} className="delete-dialog" aria-labelledby="delete-dialog-title"
    aria-describedby="delete-dialog-description" aria-busy={busy}
    onCancel={event => { event.preventDefault(); if (!busy) onCancel(); }}>
    <button type="button" className="delete-dialog-close" aria-label="关闭删除确认" disabled={busy} onClick={onCancel}>×</button>
    <h2 id="delete-dialog-title">删除会话？</h2>
    <p id="delete-dialog-description">「{chat.title || '新任务'}」将从会话列表中移除。此操作无法在页面撤销。</p>
    {error && <p className="delete-dialog-error" role="alert">{error}</p>}
    <footer>
      <button type="button" ref={cancelRef} disabled={busy} onClick={onCancel}>取消</button>
      <button type="button" className="delete-dialog-confirm" disabled={busy} onClick={onConfirm}>
        {busy ? '正在删除…' : '删除会话'}</button>
    </footer>
  </dialog>;
}

function App() {
  const [data, setData] = useState(null);
  const [failure, setFailure] = useState('');
  const [selection, setSelection] = useState(null);
  const [focused, setFocused] = useState(null);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [sidebar, setSidebar] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [archivedChats, setArchivedChats] = useState(null);
  const [archiveError, setArchiveError] = useState('');
  const [archiveRevision, setArchiveRevision] = useState(0);
  const [chatMenu, setChatMenu] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const menuRef = useRef(null);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [taskRevision, setTaskRevision] = useState(0);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [scheduleNotice, setScheduleNotice] = useState(null);
  const lastScheduleNotice = useRef(null);
  async function reload() {
    try { setData(await json('/api/chats')); setFailure(''); }
    catch (err) { setFailure(err.message); }
  }
  useEffect(() => { reload(); }, []);
  useEffect(() => {
    if (!showArchived) return;
    let current = true;
    setArchiveError('');
    json('/api/chats?archived=1')
      .then(result => { if (current) setArchivedChats(result.chats); })
      .catch(error => { if (current) setArchiveError(error.message); });
    return () => { current = false; };
  }, [showArchived, archiveRevision]);
  useEffect(() => {
    if (!chatMenu) return;
    menuRef.current?.querySelector('button')?.focus({ preventScroll: true });
    const close = () => setChatMenu(null);
    const outside = event => { if (!menuRef.current?.contains(event.target)) close(); };
    const escape = event => {
      if (event.key !== 'Escape') return;
      close();
      chatMenu.anchor.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [chatMenu]);
  useEffect(() => {
    let current = true;
    async function checkScheduleNotices() {
      try {
        const { notifications } = await json('/api/schedules/notifications');
        if (!current) return;
        const latest = notifications[0];
        if (lastScheduleNotice.current !== null && latest && latest.id !== lastScheduleNotice.current) {
          setScheduleNotice(latest);
        }
        lastScheduleNotice.current = latest?.id ?? '0';
      } catch { /* The schedule page reports connectivity errors when opened. */ }
    }
    void checkScheduleNotices();
    const timer = setInterval(checkScheduleNotices, 10_000);
    return () => { current = false; clearInterval(timer); };
  }, []);
  if (!data) return <main className="loader">{failure || '正在加载巡检工作台…'}</main>;
  const selectedDevice = data.catalog.devices.find(device => device.id === selection?.deviceId) ?? data.catalog.devices[0];
  const controlsBusy = busy || removing;
  const visibleChats = showArchived ? archivedChats ?? [] : data.chats;
  const menuChat = visibleChats.find(chat => chat.id === chatMenu?.id);
  function openChatMenu(event, chat, fromKeyboard = false) {
    if (controlsBusy || (!chat.canArchive && !chat.canDelete)) return;
    event.preventDefault();
    const anchor = event.currentTarget;
    const rect = anchor.getBoundingClientRect();
    setChatMenu({ id: chat.id, anchor,
      x: fromKeyboard ? rect.left : event.clientX, y: fromKeyboard ? rect.bottom : event.clientY });
  }
  function select(deviceId, id = null) {
    setSchedulesOpen(false);
    setSelection(previous => ({ deviceId, id, revision: (previous?.revision ?? 0) + 1 }));
    setFocused(id);
    setSidebar(false);
  }
  function requestDelete(chat) {
    chatMenu?.anchor.focus({ preventScroll: true });
    setChatMenu(null);
    if (!controlsBusy) setDeleteTarget({ chat, error: '' });
  }
  async function closeChat(chat, archive) {
    chatMenu?.anchor.focus({ preventScroll: true });
    setChatMenu(null);
    if (controlsBusy) return;
    setRemoving(true);
    setFailure('');
    if (!archive) setDeleteTarget({ chat, error: '' });
    try {
      const path = '/api/chats/' + chat.id + (archive ? '/archive' : '');
      const response = await fetch(path, { method: archive ? 'POST' : 'DELETE' });
      if (!response.ok) throw new Error((await response.json()).error ?? '会话操作失败。');
      if (focused === chat.id || selection?.id === chat.id) select(chat.deviceId, archive ? chat.id : null);
      setData(previous => ({ ...previous, chats: previous.chats.filter(item => item.id !== chat.id) }));
      setArchivedChats(previous => previous?.filter(item => item.id !== chat.id) ?? null);
      setArchiveRevision(value => value + 1);
      setTaskRevision(value => value + 1);
      if (!archive) setDeleteTarget(null);
    } catch (error) {
      if (archive) setFailure(error.message);
      else setDeleteTarget({ chat, error: error.message });
    } finally {
      setRemoving(false);
    }
  }
  return <div className="app-shell">
    {sidebar && <button className="backdrop" aria-label="关闭会话列表" onClick={() => setSidebar(false)} />}
    <aside className={'sidebar' + (sidebar ? ' open' : '')} aria-label="设备及任务会话">
      <div className="brand"><span className="brand-mark">✳</span><div><strong>巡检助手</strong><small>设备任务工作台</small></div></div>
      <button className="new-chat" disabled={controlsBusy} onClick={() => select(selectedDevice.id)}><Icon name="plus" />新建任务</button>
      {failure && <p className="sidebar-error" role="status">{failure}</p>}
      <div className="device-groups">
        <div className="sidebar-list-header">
          <p className="sidebar-label">{showArchived ? '已归档会话' : '设备与任务'}</p>
          <button type="button" className="quiet" onClick={() => { setChatMenu(null); setShowArchived(value => !value); }}>
            {showArchived ? '返回会话' : '已归档'}</button>
        </div>
        {showArchived && (archiveError || !archivedChats || !archivedChats.length) &&
          <p className="sidebar-label" role="status">{archiveError || (archivedChats ? '暂无归档会话' : '正在读取归档会话…')}</p>}
        {data.catalog.devices.map(device => <section className="device-group" key={device.id}>
          <div className={'device-row' + (device.id === selectedDevice.id ? ' selected' : '')}>
            <button className="device-select" disabled={controlsBusy} onClick={() => select(device.id)}><span className="device-dot" />{device.name}</button>
            <button className="device-add" disabled={controlsBusy} aria-label={device.name + '新建任务'} onClick={() => select(device.id)}><Icon name="plus" size={16} /></button>
          </div>
          {visibleChats.filter(chat => chat.deviceId === device.id).map(chat => (
            <div key={chat.id} className="chat-row">
              <button className="chat-link" disabled={controlsBusy} aria-current={focused === chat.id}
                aria-haspopup={chat.canArchive || chat.canDelete ? 'menu' : undefined}
                title={chat.title || '新任务'} onClick={() => select(device.id, chat.id)}
                onContextMenu={event => openChatMenu(event, chat)}
                onKeyDown={event => {
                  if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openChatMenu(event, chat, true);
                }}><Icon name="chat" size={15} /><span>{chat.title || '新任务'}</span></button>
            </div>
          ))}
        </section>)}
      </div>
      <div className="sidebar-footer"><span className="local-indicator" /> 本地模拟 <small>{data.mode === 'model' ? '模型解析' : '仅页面操作'}</small></div>
    </aside>
    {menuChat && !controlsBusy && <div className="chat-context-menu" role="menu" aria-label="会话操作" ref={menuRef}
      style={{ left: `clamp(8px, ${chatMenu.x}px, calc(100vw - 156px))`, top: `clamp(8px, ${chatMenu.y}px, calc(100vh - 96px))` }}
      onKeyDown={event => {
        if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        const buttons = [...event.currentTarget.querySelectorAll('button')];
        const step = event.key === 'ArrowDown' ? 1 : -1;
        buttons[(buttons.indexOf(event.target) + step + buttons.length) % buttons.length]?.focus();
      }}>
      {menuChat.canArchive && <button type="button" role="menuitem" onClick={() => closeChat(menuChat, true)}>
        <Icon name="panel" size={15} />归档会话</button>}
      {menuChat.canDelete && <button type="button" role="menuitem" onClick={() => requestDelete(menuChat)}>
        <Icon name="trash" size={15} />删除会话</button>}
    </div>}
    <main className="workspace">
      <header className="workspace-header"><button className="mobile-menu" aria-label="打开会话列表" onClick={() => setSidebar(true)}><Icon name="panel" /></button><span>巡检对话</span>
        <button className="task-toggle" disabled={controlsBusy} aria-expanded={schedulesOpen} onClick={() => {
          if (!schedulesOpen && focused) setSelection(previous => ({ ...previous, deviceId: selectedDevice.id, id: focused }));
          setTasksOpen(false);
          setSchedulesOpen(value => !value);
        }}>定时任务</button>
        <button className="task-toggle" aria-expanded={tasksOpen} onClick={() => { setSchedulesOpen(false); setTasksOpen(value => !value); }}><Icon name="panel" size={16} />任务面板</button></header>
      {scheduleNotice && <div className="notice schedule-notice" role="status">
        <span>{scheduleNotice.detail.text}</span>
        <button type="button" aria-label="关闭通知" onClick={() => setScheduleNotice(null)}>×</button>
      </div>}
      {schedulesOpen ? <SchedulePanel catalog={data.catalog} deviceId={selectedDevice.id} onClose={() => setSchedulesOpen(false)} /> :
        <Thread key={selection?.revision ?? 0} selection={selection ?? { id: null }} device={selectedDevice} catalog={data.catalog}
        modelName={data.modelName} disabled={removing} onBusy={setBusy} onUpdate={id => { setFocused(id); reload(); }}
        onTaskChange={(id, tasks) => {
          setTaskRevision(value => value + 1);
          if (!tasks.length) return;
          const canDelete = tasks.every(task => terminalTask(task.status));
          const update = chats => chats?.map(chat => chat.id === id ? { ...chat, canDelete } : chat);
          setData(previous => ({ ...previous, chats: update(previous.chats) }));
          setArchivedChats(update);
        }} />}
      {tasksOpen && <TaskPanel key={selectedDevice.id} device={selectedDevice} busy={controlsBusy} revision={taskRevision} onClose={() => setTasksOpen(false)}
        onOpen={(id, chatDeviceId) => { select(chatDeviceId ?? selectedDevice.id, id); setTasksOpen(false); }} />}
    </main>
    {deleteTarget && <DeleteChatDialog {...deleteTarget} busy={removing}
      onCancel={() => setDeleteTarget(null)} onConfirm={() => closeChat(deleteTarget.chat, false)} />}
  </div>;
}

createRoot(document.getElementById('root')).render(<App />);

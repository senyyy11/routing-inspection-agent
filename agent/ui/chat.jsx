import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Virtuoso } from 'react-virtuoso';
import { parseEvents } from './stream.js';
import { TaskPanel } from './task-panel.jsx';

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

const phaseNames = { draft: '草稿', active: '已下发', completed: '已完成', canceled: '已取消', failed: '执行失败', dispatch_unknown: '回执待核实' };
const archivablePhases = new Set(['completed', 'canceled', 'failed']);
const suggestions = [
  ['map', '巡检默认路线', { type: 'default_route' }],
  ['activity', '查看设备状态', { type: 'device_status' }],
  ['clock', '选择巡检区域', null],
  ['image', '查看任务结果', null]
];

function ProposalCard({ card, current, disabled, onChoice }) {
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
  const title = card.kind === 'cancel' ? '确认取消任务' : '巡检任务确认';
  return <section className="proposal-card" aria-label={title}>
    <header><strong>{title}</strong><span>{active ? `${seconds} 秒内确认` : current ? '已过期' : '已关闭'}</span></header>
    <dl>
      <dt>设备</dt><dd>{details.device}</dd>
      {card.kind === 'cancel' ? <><dt>任务编号</dt><dd>{card.taskId}</dd></> : <>
        <dt>目的地</dt><dd>{details.points.map(point => point.name).join(' → ')}</dd>
        <dt>技能</dt><dd>{details.points.map(point => point.skill).join(' → ')}</dd>
        <dt>执行时间</dt><dd>{details.time}</dd>
        <dt>参数</dt><dd>{details.count} 次 · {details.priority}优先级</dd>
        {card.kind === 'busy' && <><dt>正在运行</dt><dd>任务 {card.taskId}</dd></>}
      </>}
    </dl>
    {active && <footer>
      {card.kind === 'submit' && <button className="accent" disabled={disabled} onClick={() => onChoice(card, 'submit', '确认执行')}>确认执行</button>}
      {card.kind === 'busy' && <>
        <button className="accent" disabled={disabled} onClick={() => onChoice(card, 'queue', '不打断，排队')}>排队</button>
        <button disabled={disabled} onClick={() => onChoice(card, 'interrupt', '确认打断并下发')}>打断并下发</button>
      </>}
      {card.kind === 'cancel' && <button className="accent" disabled={disabled} onClick={() => onChoice(card, 'cancel', '确认取消任务')}>确认取消</button>}
      <button disabled={disabled} onClick={() => onChoice(card, 'dismiss', '撤回操作提议')}>取消</button>
      {card.kind !== 'cancel' && <button disabled={disabled} onClick={() => onChoice(card, 'edit', '修改参数')}>修改参数</button>}
    </footer>}
  </section>;
}

function Message({ message, pendingId, disabled, onChoice }) {
  const user = message.role === 'user';
  return <article className={'message ' + (user ? 'user-message' : 'assistant-message')} data-message-role={message.role}>
    {!user && <span className="reply-mark" aria-hidden="true">✳</span>}
    <div className="message-content">
      {message.kind === 'chat' && <small>模型回复</small>}
      <div className="message-text">{message.text || <span className="working">{message.stage ?? '正在处理'}</span>}
        {message.streaming && message.text && <span className="caret" aria-hidden="true" />}
      </div>
      {message.card && <ProposalCard card={message.card} current={message.card.id === pendingId}
        disabled={disabled} onChoice={onChoice} />}
      {message.images?.filter(image => /^https?:\/\/|^data:image\/svg\+xml,/.test(image.url)).map((image, index) =>
        <img key={index} src={image.url} alt={image.label ?? '巡检图片'} loading="lazy" />)}
    </div>
  </article>;
}

function Thread({ selection, device, catalog, modelName, disabled, onUpdate, onBusy }) {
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
  const historyCount = history.items.length;
  const path = id => '/api/chats/' + id;

  function restore(data) {
    setSession(data.session);
    setArea(data.session.draft.area ?? '');
    setHistory({ items: data.messages, first: 1000000000, before: data.before });
  }

  useEffect(() => {
    if (!selection.id) return;
    let current = true;
    json(path(selection.id)).then(data => {
      if (current) restore(data);
    }).catch(err => { if (current) setError(err.message); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [selection.id]);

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
        body: JSON.stringify({ ...(action ? { action } : { text }), turnId: crypto.randomUUID() })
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
          setArea(data.session.draft.area ?? '');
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

  const canChooseArea = !session || session.phase === 'draft';
  const areas = [...new Set(catalog.points.map(point => point.area))];
  const phase = session?.phase ?? 'draft';
  const archived = Boolean(session?.archivedAt);
  const pending = !archived && session?.pending?.state === 'proposed' ? session.pending : null;
  async function choose(card, choice, label) {
    await send(label, { type: 'confirm', choice, id: card.id });
    if (choice === 'edit') composer.current?.focus();
  }
  const empty = !loading && !historyCount;
  return <>
    <div className="thread-info">
      <span className="device-tag"><span className="device-dot" />{device.name}</span>
      <span className="phase">{phaseNames[phase] ?? phase}</span>
      {archived && <span className="phase">已归档</span>}
      {session?.taskId && <span className="task-id">任务 {session.taskId}</span>}
      {!archived && phase !== 'completed' && !empty && <button type="button" className="quiet" disabled={disabled || sending || loading}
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
      <Virtuoso ref={list} className="history" data={history.items} firstItemIndex={history.first}
        initialTopMostItemIndex={historyCount - 1}
        computeItemKey={(_index, item) => item.clientKey ?? item.id}
        atBottomStateChange={value => { bottom.current = value; setAtBottom(value); }}
        followOutput={isAtBottom => isAtBottom ? 'auto' : false}
        increaseViewportBy={180}
        itemContent={(_index, item) => <Message message={item} pendingId={pending?.id}
          disabled={disabled || sending} onChoice={choose} />} />
      {!atBottom && <button className="latest" onClick={() => list.current?.scrollToIndex({ index: 'LAST', align: 'end' })}>↓ 最新消息</button>}
    </div>}
    <div className="composer-zone">
      {error && <div className="notice" role="status">{error}<button aria-label="关闭提示" onClick={() => setError('')}>×</button></div>}
      {!archived && <form className="composer" onSubmit={event => { event.preventDefault(); send(draft); }}>
        <textarea ref={composer} value={draft} onChange={event => setDraft(event.target.value)} rows={2} maxLength={1000}
          aria-label="消息" placeholder={phase === 'completed' ? '查询本任务的检测结果、告警或图片…' : '给巡检助手发消息…'}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              send(draft);
            }
          }} />
        <div className="composer-actions">
          {canChooseArea && <button type="button" className="quiet" aria-expanded={areaOpen} onClick={() => setAreaOpen(!areaOpen)}><Icon name="map" size={16} />{area || '选择区域'}</button>}
          {phase === 'draft' && session && Object.keys(session.draft).length > 0 &&
            <button type="button" className="quiet" disabled={disabled || sending}
              onClick={() => send('核对当前草稿', { type: 'review_draft' })}>核对草稿</button>}
          {phase === 'active' && <button type="button" className="quiet" disabled={disabled || sending}
            onClick={() => send('申请取消本会话任务', { type: 'cancel_request' })}>取消本任务</button>}
          {phase === 'completed' && <span className="composer-hint">本会话仅查询原任务结果</span>}
          <small className="composer-model" title={modelName ?? '未配置模型'}>{modelName ?? '未配置模型'}</small>
          <button type="submit" className="send" aria-label="发送" disabled={disabled || sending || loading || !draft.trim()}><Icon name="arrow" size={20} /></button>
        </div>
        {canChooseArea && areaOpen && <div className="area-picker">
          <select aria-label="巡检区域" value={area} onChange={event => setArea(event.target.value)}>
            <option value="">选择巡检区域</option>
            {areas.map(name => <option key={name}>{name}</option>)}
          </select>
          <button type="button" disabled={!area || sending} onClick={() => {
            setAreaOpen(false);
            send('选择区域：' + area, { type: 'select_area', area });
          }}>使用此区域</button>
          {area && <span>{catalog.points.filter(point => point.area === area).map(point => point.name).join('、')}</span>}
        </div>}
      </form>}
      <p className="footnote">{archived ? '已归档 · 历史记录' : sending ? '正在处理请求…' : '本地模拟环境 · 设备回执以对话中的记录为准'}</p>
    </div>
  </>;
}

function App() {
  const [data, setData] = useState(null);
  const [failure, setFailure] = useState('');
  const [selection, setSelection] = useState(null);
  const [focused, setFocused] = useState(null);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [sidebar, setSidebar] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  async function reload() {
    try { setData(await json('/api/chats')); setFailure(''); }
    catch (err) { setFailure(err.message); }
  }
  useEffect(() => { reload(); }, []);
  if (!data) return <main className="loader">{failure || '正在加载巡检工作台…'}</main>;
  const selectedDevice = data.catalog.devices.find(device => device.id === selection?.deviceId) ?? data.catalog.devices[0];
  const controlsBusy = busy || removing;
  function select(deviceId, id = null) {
    setSelection(previous => ({ deviceId, id, revision: (previous?.revision ?? 0) + 1 }));
    setFocused(id);
    setSidebar(false);
  }
  async function closeChat(chat) {
    const archive = archivablePhases.has(chat.phase);
    if (controlsBusy || (!archive && !window.confirm(`删除草稿会话「${chat.title || '新任务'}」？`))) return;
    setRemoving(true);
    setFailure('');
    try {
      const path = '/api/chats/' + chat.id + (archive ? '/archive' : '');
      const response = await fetch(path, { method: archive ? 'POST' : 'DELETE' });
      if (!response.ok) throw new Error((await response.json()).error ?? '会话操作失败。');
      if (focused === chat.id || selection?.id === chat.id) select(chat.deviceId, archive ? chat.id : null);
      setData(previous => ({ ...previous, chats: previous.chats.filter(item => item.id !== chat.id) }));
    } catch (error) {
      setFailure(error.message);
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
      <div className="device-groups"><p className="sidebar-label">设备与任务</p>
        {data.catalog.devices.map(device => <section className="device-group" key={device.id}>
          <div className={'device-row' + (device.id === selectedDevice.id ? ' selected' : '')}>
            <button className="device-select" disabled={controlsBusy} onClick={() => select(device.id)}><span className="device-dot" />{device.name}</button>
            <button className="device-add" disabled={controlsBusy} aria-label={device.name + '新建任务'} onClick={() => select(device.id)}><Icon name="plus" size={16} /></button>
          </div>
          {data.chats.filter(chat => chat.deviceId === device.id).map(chat => {
            const archive = archivablePhases.has(chat.phase);
            const action = archive ? '归档会话' : '删除草稿';
            return <div key={chat.id} className="chat-row">
              <button className="chat-link" disabled={controlsBusy} aria-current={focused === chat.id}
                title={chat.title || '新任务'} onClick={() => select(device.id, chat.id)}><Icon name="chat" size={15} /><span>{chat.title || '新任务'}</span></button>
              {(archive || (chat.phase === 'draft' && !chat.taskId)) &&
                <button className="chat-delete" disabled={controlsBusy} title={action} aria-label={action + ' ' + (chat.title || '新任务')}
                  onClick={() => closeChat(chat)}><Icon name={archive ? 'panel' : 'trash'} size={15} /></button>}
            </div>;
          })}
        </section>)}
      </div>
      <div className="sidebar-footer"><span className="local-indicator" /> 本地模拟 <small>{data.mode === 'model' ? '模型解析' : '仅页面操作'}</small></div>
    </aside>
    <main className="workspace">
      <header className="workspace-header"><button className="mobile-menu" aria-label="打开会话列表" onClick={() => setSidebar(true)}><Icon name="panel" /></button><span>巡检对话</span><button className="task-toggle" aria-expanded={tasksOpen} onClick={() => setTasksOpen(value => !value)}><Icon name="panel" size={16} />任务面板</button></header>
      <Thread key={selection?.revision ?? 0} selection={selection ?? { id: null }} device={selectedDevice} catalog={data.catalog}
        modelName={data.modelName} disabled={removing} onBusy={setBusy} onUpdate={id => { setFocused(id); reload(); }} />
      {tasksOpen && <TaskPanel key={selectedDevice.id} device={selectedDevice} busy={controlsBusy} onClose={() => setTasksOpen(false)}
        onOpen={id => { select(selectedDevice.id, id); setTasksOpen(false); }} />}
    </main>
  </div>;
}

createRoot(document.getElementById('root')).render(<App />);

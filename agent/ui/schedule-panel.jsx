import { useEffect, useState } from 'react';
import { RouteStops, formatGlobalDetections } from './route-stops.jsx';
import { inspectionSkill, priorityLabel, priorityLabels as priorities } from '../agent/inspection-skill.js';
import { scheduleRunLabels } from '../agent/task-state.js';

const states = { ...scheduleRunLabels, failed: '失败' };

async function request(path, input) {
  const response = await fetch(path, input === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input)
  });
  if (response.status === 204) return;
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? '请求失败。');
  return data;
}

function formatTime(value, timeZone) {
  return value ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone }).format(new Date(value)) : '—';
}

function pointAvailableOn(point, deviceId) {
  return !Array.isArray(point.available_on) || point.available_on.length === 0 || point.available_on.includes(deviceId);
}

function pointCapabilities(point) {
  if (Array.isArray(point.capabilities)) return point.capabilities.filter(Boolean);
  return typeof point.detection === 'string' && point.detection.trim() ? [point.detection.trim()] : [];
}

function detectionDisplayName(code, catalog) {
  const name = catalog?.detectionCatalog?.[code]?.name ?? catalog?.detections?.[code] ?? code;
  return /检测$|报警$/u.test(name) ? name : `${name}检测`;
}

export function ScheduleSummary({ details, route }) {
  return <>
    {route ?? <RouteStops details={details} />}
    <dl>
      <dt>设备</dt><dd>{details.device}</dd>
      <dt>全局任务</dt><dd>{formatGlobalDetections(details)}</dd>
      <dt>规则</dt><dd>{details.recurrence}</dd>
      {details.previousPoints?.length > 0 && <><dt>原路线</dt><dd>{details.previousPoints.join(' → ')}</dd></>}
      <dt>有效期</dt><dd>{details.startsOn} 起 · {details.endsOn ? '至 ' + details.endsOn : '直到手动取消'}</dd>
      <dt>参数</dt><dd>{details.count} 次 · {priorityLabel(details.priority, details.priority_source)}</dd>
    </dl>
    <p>{details.isDaily ? '每日任务将在规则生效时一次性下发至设备，由设备每日自动执行（后续不每日重算路线）。'
      : '任务将提前一天逐次下发至设备，每次执行记录将归档至本规则任务数据区；具体执行时间及冲突处理由设备决定。'}</p>
    {details.dynamicRoute && <p>此范围内新增的点位将自动加入巡检。</p>}
    {details.notices?.map((notice, index) => <p className="proposal-hint" key={index}>{notice.text}</p>)}
  </>;
}

function ScheduleForm({ catalog, deviceId, rule, siteTimeZone, onPreview, onClose, busy }) {
  const config = rule?.config;
  const zone = config?.timing.timeZone ?? siteTimeZone;
  const [targetDevice, setTargetDevice] = useState(rule?.device_id ?? deviceId);
  const [points, setPoints] = useState(() => config?.command.points.map(point => point.pointId) ?? []);
  const [editPoints, setEditPoints] = useState(!rule);
  const enabledPointDefs = Object.values(catalog.detectionCatalog ?? {})
    .filter(item => item && item.enabled !== false && item.scope === 'point');
  const enabledGlobalDefs = Object.values(catalog.detectionCatalog ?? {})
    .filter(item => item && item.enabled !== false && item.scope === 'global');
  const [selectedPointDetections, setSelectedPointDetections] = useState(() => {
    const existing = new Set();
    for (const pt of config?.command?.points ?? []) {
      const list = Array.isArray(pt.detections) ? pt.detections : (pt.detection ? [pt.detection] : []);
      for (const code of list) if (code) existing.add(code);
    }
    return [...existing];
  });
  const [globalDetection, setGlobalDetection] = useState(() => {
    const existing = config?.command?.global_detections;
    if (Array.isArray(existing) && existing.length) return existing[0];
    if (typeof existing === 'string' && existing.trim()) return existing.trim().split(',')[0].trim();
    return '';
  });
  const [noEnd, setNoEnd] = useState(config?.timing.endsOn === null);
  const [hour, setHour] = useState(config ? String(config.timing.hour).padStart(2, '0') + ':' + String(config.timing.minute).padStart(2, '0') : '08:00');
  const [weekdays, setWeekdays] = useState(config?.timing.cron.split(' ').at(-1) ?? '*');
  function togglePointDetection(code, checked) {
    setSelectedPointDetections(prev => (checked ? [...new Set([...prev, code])] : prev.filter(item => item !== code)));
  }
  function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const [h, m] = hour.split(':').map(Number);
    const pointParams = editPoints ? points.map(pointId => {
      const point = catalog.points.find(item => item.id === pointId);
      const matched = point ? pointCapabilities(point).filter(code => selectedPointDetections.includes(code)) : [];
      return matched.length ? { point: pointId, detections: matched } : { point: pointId };
    }) : undefined;
    const hasPerPointDetection = Boolean(pointParams?.some(item => item.detections?.length));
    const globalDetections = globalDetection ? [globalDetection] : [];
    const selectedDetections = [
      ...selectedPointDetections,
      ...(globalDetection ? [globalDetection] : [])
    ];
    const detectionParams = editPoints
      ? (hasPerPointDetection
          ? { global_detections: globalDetections }
          : globalDetections.length
            ? { detections: globalDetections, global_detections: globalDetections }
            : { detections: ['routine'], global_detections: [] })
      : {
          detections: selectedDetections.length ? selectedDetections : ['routine'],
          global_detections: globalDetections,
          taskDetections: null
        };
    onPreview({
      deviceId: form.get('device'),
      ...(rule && { scheduleId: rule.id, baseVersion: rule.version }),
      recurrence: { cron: `${m} ${h} * * ${weekdays}`, timeZone: form.get('zone'),
        startsOn: form.get('start'), endsOn: noEnd ? null : form.get('end') },
      params: { ...(editPoints && { points: pointParams }), ...detectionParams, count: Number(form.get('count')),
        ...(form.get('priority') && { priority: form.get('priority') }) }
    });
  }
  return <form className="schedule-form" onSubmit={submit}>
    <h2>{rule ? '修改规则' : '新建规则'}</h2>
    {rule && <input type="hidden" name="device" value={rule.device_id} />}
    {!rule && <label>设备<select name="device" value={targetDevice} onChange={event => setTargetDevice(event.target.value)}>
      {catalog.devices.map(device => <option key={device.id} value={device.id}>{device.name}</option>)}</select></label>}
    <label>执行时间<input type="time" required value={hour} onChange={event => setHour(event.target.value)} /></label>
    <label>重复范围<input required value={weekdays} onChange={event => setWeekdays(event.target.value)}
      aria-describedby="schedule-weekdays" /></label>
    <small id="schedule-weekdays">每天填 *，工作日填 1-5，周日为 0，可用逗号选择星期。</small>
    <label>站点时区<input name="zone" required defaultValue={zone} /></label>
    <label>生效日期<input name="start" type="date" required defaultValue={config?.timing.startsOn} /></label>
    <label>截止日期<input name="end" type="date" required={!noEnd} disabled={noEnd} defaultValue={config?.timing.endsOn ?? ''} /></label>
    <label><input type="checkbox" checked={noEnd} onChange={event => setNoEnd(event.target.checked)} />直到手动取消</label>
    <label>执行次数<input name="count" type="number" min="1" max="20" defaultValue={config?.command.count ?? 1} required /></label>
    <label>优先级<select name="priority" defaultValue="">
      <option value="">{config ? '沿用已确认优先级' : `技能默认（${priorities[(catalog.skills?.inspection ?? inspectionSkill).default_priority]}）`}</option>
      {Object.entries(priorities).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
    <fieldset>
      <legend>检测任务</legend>
      {enabledPointDefs.map(item => (
        <label key={item.code}>
          <input type="checkbox" checked={selectedPointDetections.includes(item.code)}
            onChange={event => togglePointDetection(item.code, event.target.checked)} />
          点位{detectionDisplayName(item.code, catalog)}（仅对支持点位生效）
        </label>
      ))}
      {enabledGlobalDefs.length > 0 && <label>全局检测（单次最多选 1 项）
        <select value={globalDetection} onChange={event => setGlobalDetection(event.target.value)}>
          <option value="">无（仅默认火情）</option>
          {enabledGlobalDefs.map(item => (
            <option key={item.code} value={item.code}>{detectionDisplayName(item.code, catalog)}（全程）</option>
          ))}
        </select>
      </label>}
      <small>火情检测默认全程开启，无需单独选择；若均不勾选则执行常规巡检。</small>
    </fieldset>
    {rule && <label><input type="checkbox" checked={editPoints} onChange={event => setEditPoints(event.target.checked)} />改为手动指定点位</label>}
    {editPoints && <><fieldset><legend>巡检点位</legend>{catalog.points.filter(point => pointAvailableOn(point, targetDevice)
      || points.includes(point.id)).map(point => {
      const caps = pointCapabilities(point).map(code => detectionDisplayName(code, catalog));
      return <label key={point.id}>
      <input type="checkbox" checked={points.includes(point.id)} onChange={event => setPoints(previous =>
        event.target.checked ? [...previous, point.id] : previous.filter(id => id !== point.id))} />
      {point.name}{caps.length > 0 && ` · 支持${caps.join('、')}`}{!pointAvailableOn(point, targetDevice) && ' · 当前设备不可用'}</label>;
    })}
      {points.filter(id => !catalog.points.some(point => point.id === id)).map(id => <label key={id}>
        <input type="checkbox" checked onChange={() => setPoints(previous => previous.filter(pointId => pointId !== id))} />原点位 · 已不可用
      </label>)}
    </fieldset>
    <div>巡检顺序 {points.map(id => catalog.points.find(point => point.id === id)?.name ?? '已不可用点位').join(' → ')}</div></>}
    <footer><button disabled={busy || (editPoints && !points.length)} type="submit">查看确认卡片</button><button type="button" onClick={onClose}>取消</button></footer>
  </form>;
}

function RunList({ runs, timeZone }) {
  const groups = new Map();
  for (const run of runs) {
    if (!groups.has(run.slot_key)) groups.set(run.slot_key, []);
    groups.get(run.slot_key).push(run);
  }
  const detail = run => <>{formatTime(run.planned_at, timeZone)} · {states[run.state] ?? run.state} · 规则 v{run.schedule_version}
    {run.dispatched_at && <small> · 下发 {formatTime(run.dispatched_at, timeZone)}</small>}
    {run.reason && <small> · {run.reason}</small>}
    {run.route_snapshot && <div>本次点位 {run.route_snapshot.points.map(point => point.name).join(' → ') || '无'}</div>}
    {run.route_snapshot?.notices.map((notice, index) => <div key={index}>{notice.text}</div>)}
    {run.late_result && <small> · 迟到回报 {states[run.late_result.state] ?? run.late_result.state}
      {run.late_result.reason && ' · ' + run.late_result.reason}</small>}
    {run.device_task_id && <small> · 任务 {run.device_task_id}</small>}
    {Number.isFinite(run.progress) && <small> · 进度 {run.progress}%</small>}
    {run.results?.length > 0 && <div>结果 {run.results.join('；')}</div>}
    {run.alarms?.length > 0 && <div>告警 {run.alarms.join('；')}</div>}</>;
  return <ul>{[...groups].map(([key, [latest, ...old]]) => <li key={key}>
    <div>{detail(latest)}</div>
    {old.length > 0 && <details><summary>历史版本（{old.length}）</summary>
      {old.map(run => <div key={run.id}>{detail(run)}</div>)}</details>}
  </li>)}</ul>;
}

export function SchedulePanel({ catalog, deviceId, onClose }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState(null);
  const [preview, setPreview] = useState(null);
  const [selected, setSelected] = useState(null);
  const [showDeleted, setShowDeleted] = useState(false);
  const [runs, setRuns] = useState([]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let current = true;
    async function refresh() {
      try {
        const result = await request('/api/schedules?includeDeleted=' + showDeleted);
        const history = selected ? await request('/api/schedules/' + selected.id + '/runs') : null;
        if (current) { setData(result); setRuns(history?.runs ?? []); }
      } catch (error) { if (current) setError(error.message); }
    }
    void refresh();
    const timer = setInterval(refresh, 10_000);
    return () => { current = false; clearInterval(timer); };
  }, [selected, busy, showDeleted]);
  useEffect(() => {
    if (!preview) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [preview]);
  async function act(fn) {
    setBusy(true);
    setError('');
    try { await fn(); }
    catch (error) { setError(error.message); }
    finally { setBusy(false); }
  }
  return <section className="schedule-page">
    <header><h1>定时任务</h1><button onClick={onClose}>返回对话</button></header>
    {error && <p role="alert">{error}</p>}
    {!data ? <p>正在读取规则…</p> : <>
      {!data.enabled && <p>当前设备连接尚未启用定时任务协议。</p>}
      <button disabled={!data.enabled || busy} onClick={() => { setEditor({}); setPreview(null); }}>新建规则</button>
      <label><input type="checkbox" checked={showDeleted} onChange={event => setShowDeleted(event.target.checked)} />显示已删除规则</label>
      {editor && <div hidden={Boolean(preview)}><ScheduleForm key={editor.id ?? 'new'} catalog={catalog} deviceId={deviceId}
        rule={editor.id ? editor : null} siteTimeZone={data.siteTimeZone} busy={busy}
        onClose={() => setEditor(null)} onPreview={input => act(async () => setPreview(await request('/api/schedules/proposals', input)))} /></div>}
      {preview && <section className="proposal-card proposal-card--route">
        <ScheduleSummary details={preview.details} />
        <footer><button disabled={busy || now >= Date.parse(preview.expiresAt)} onClick={() => act(async () => {
          const result = await request('/api/schedules/proposals/' + preview.id + '/confirm', {});
          if (result.preview || result.error) {
            setPreview(result.preview ?? null);
            setError(result.message ?? result.error);
            return;
          }
          setPreview(null);
          setEditor(null);
        })}>确认规则</button><button disabled={busy} onClick={() => act(async () => {
          await request('/api/schedules/proposals/' + preview.id + '/dismiss', {});
          setPreview(null);
        })}>返回修改</button>
        <button disabled={busy} onClick={() => act(async () => {
          await request('/api/schedules/proposals/' + preview.id + '/dismiss', {});
          setPreview(null);
          setEditor(null);
        })}>取消</button>
        {now >= Date.parse(preview.expiresAt) && <span>确认已过期</span>}</footer>
      </section>}
      <div className="schedule-rules">{data.schedules.map(rule => <article key={rule.id}>
        <strong>{catalog.devices.find(device => device.id === rule.device_id)?.name ?? rule.device_id}</strong>
        <div>{rule.config.timing.label} · {states[rule.state]} · v{rule.version}</div>
        <small>{rule.is_daily ? `设备每日自动执行 · 任务 ${rule.device_task_id ?? '—'}${rule.device_sync_state ? ' · ' + rule.device_sync_state : ''}` : '平台提前一天下发'}</small>
        <small>有效期 {rule.config.timing.startsOn} 至 {rule.config.timing.endsOn ?? '手动取消'}</small>
        <div>下次计划 {formatTime(rule.nextExecutionAt, rule.config.timing.timeZone)}</div>
        <div>当前点位 {rule.currentPoints?.join(' → ') || '无'}</div>
        {rule.latestRouteChange && <small>最近一次变化 · {rule.latestRouteChange.text}</small>}
        <footer>
          <button onClick={() => { setRuns([]); setSelected(rule); }}>执行历史</button>
          {rule.state === 'active' && <button disabled={busy || !data.enabled} onClick={() => {
            if (window.confirm('仅取消今天的这一次巡检，明天及后续照常执行？')) void act(() => request('/api/schedules/' + rule.id + '/skip', {}));
          }}>取消今日本次</button>}
          {rule.state !== 'deleted' && <button disabled={busy || !data.enabled || rule.state === 'updating'}
            onClick={() => { setEditor(rule); setPreview(null); }}>修改</button>}
          {['active', 'updating', 'paused'].includes(rule.state) && <button disabled={busy || !data.enabled}
            onClick={() => act(() => request('/api/schedules/' + rule.id + (rule.state === 'paused' ? '/resume' : '/pause'), {}))}>
            {rule.state === 'paused' ? '启用' : '暂停'}</button>}
          {rule.state !== 'deleted' && <button disabled={busy || !data.enabled} onClick={() => {
            if (window.confirm('彻底取消并删除整条定时规则，以后不再执行？')) void act(() => request('/api/schedules/' + rule.id + '/delete', {}));
          }}>删除</button>}
        </footer>
      </article>)}</div>
      {selected && <section><h2>执行历史</h2>
        {runs.length ? <RunList runs={runs} timeZone={selected.config.timing.timeZone} /> : <p>暂无执行记录。</p>}</section>}
      <section><h2>通知</h2>{data.notifications.length ? <ul>{data.notifications.map(notice => <li key={notice.id}>
        {formatTime(notice.detail.plannedAt ?? notice.created_at, notice.detail.timeZone ?? data.siteTimeZone)} · {notice.detail.text}
      </li>)}</ul> : <p>暂无通知。</p>}</section>
    </>}
  </section>;
}

import { useEffect, useState } from 'react';

const labels = {
  active: '已下发', accepted: '已接收', queued: '已排队', running: '执行中',
  completed: '已完成', canceled: '已取消', failed: '执行失败', rejected: '设备拒绝',
  dispatch_unknown: '回执待核实', not_sent: '未发送'
};

export function TaskPanel({ device, onClose, onOpen, busy }) {
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    fetch('/api/tasks?deviceId=' + encodeURIComponent(device.id), { signal: controller.signal })
      .then(async response => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error ?? '无法读取任务列表。');
        setResult(data.tasks);
      })
      .catch(error => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [device.id, refresh, busy]);

  return <aside className="task-panel" aria-label="任务面板">
    <header><div><strong>任务面板</strong><p>{device.name} · 最近 50 条</p></div>
      <button onClick={() => setRefresh(value => value + 1)}>刷新</button>
      <button onClick={onClose} aria-label="关闭任务面板">×</button>
    </header>
    <p className="panel-note">展示最近一次设备回执，实时状态可在对应会话中查询。</p>
    {error ? <p role="status" className="panel-note">{error}</p>
      : result === null ? <p role="status" className="panel-note">正在读取任务…</p>
      : result.length === 0 ? <p className="panel-note">这台设备暂无任务记录。</p>
      : <ul>{result.map(task => <li key={task.chatId}>
        <button disabled={busy || task.chatDeleted} onClick={() => onOpen(task.chatId)}>
          <strong>{task.title || task.taskId || '巡检任务'}</strong>
          <span>{labels[task.status] ?? '状态待核实'}</span>
          {(task.taskId || task.chatDeleted) && <small>{task.taskId && '任务 ' + task.taskId}{task.chatDeleted && ' · 会话已删除'}</small>}
        </button>
      </li>)}</ul>}
  </aside>;
}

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
  const [offset, setOffset] = useState(0);
  const [nextOffset, setNextOffset] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setResult(null);
    const query = new URLSearchParams({ deviceId: device.id, offset });
    fetch('/api/tasks?' + query, { signal: controller.signal })
      .then(async response => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error ?? '无法读取任务列表。');
        setResult(data.tasks);
        setNextOffset(data.nextOffset);
      })
      .catch(error => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [device.id, refresh, busy, offset]);

  return <aside className="task-panel" aria-label="任务面板">
    <header><div><strong>任务面板</strong><p>{device.name}</p></div>
      <button onClick={() => { setOffset(0); setRefresh(value => value + 1); }}>刷新</button>
      <button onClick={onClose} aria-label="关闭任务面板">×</button>
    </header>
    <p className="panel-note">打开任务查看会话，已归档的会话可回看历史。</p>
    {error ? <p role="status" className="panel-note">{error}</p>
      : result === null ? <p role="status" className="panel-note">正在读取任务…</p>
      : result.length === 0 ? <p className="panel-note">这台设备暂无任务记录。</p>
      : <ul>{result.map(task => <li key={task.chatId}>
        <button disabled={busy || task.chatDeleted} onClick={() => onOpen(task.chatId)}>
          <strong>{task.title || task.taskId || '巡检任务'}</strong>
          <span>{labels[task.status] ?? '状态待核实'}</span>
          {(task.taskId || task.chatDeleted || task.chatArchived) && <small>{task.taskId && '任务 ' + task.taskId}
            {task.chatDeleted && ' · 会话已删除'}{task.chatArchived && ' · 已归档'}</small>}
        </button>
      </li>)}</ul>}
    {(offset > 0 || nextOffset !== null) && <footer className="panel-note">
      {offset > 0 && <button disabled={busy || result === null} onClick={() => setOffset(offset - 50)}>上一页</button>}
      {nextOffset !== null && <button disabled={busy || result === null} onClick={() => setOffset(nextOffset)}>下一页</button>}
    </footer>}
  </aside>;
}

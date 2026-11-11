import { randomUUID } from 'node:crypto';
import mqtt from 'mqtt';
import { requestTopic, replyTopic } from './backend/device.js';

// DEVICE_STUB: simulated device scheduling, outcomes, alarms and images. No real patrol occurs.
export async function startDog(url, id, initialState = 'idle') {
  const client = mqtt.connect(url);
  const tasks = new Map();
  const responses = new Map();
  let running;
  let state = initialState;
  if (state === 'busy') running = { taskId: 'existing-task', taskName: '模拟预置任务', priority: 'high', status: 'running', finishAt: Infinity };
  function advance() {
    const now = Date.now();
    if (running?.finishAt <= now) {
      running.status = 'completed';
      running = null;
      state = 'idle';
    }
    if (state !== 'idle') return;
    const priorities = { high: 0, normal: 1, low: 2 };
    const next = [...tasks.values()].filter(t => t.status === 'queued' && Date.parse(t.startAt) <= now)
      .sort((a, b) => priorities[a.priority] - priorities[b.priority])[0];
    if (!next) return;
    next.status = 'running';
    next.finishAt = now + 3000;
    running = next;
    state = 'busy';
  }
  function respond(request) {
    advance();
    const task = tasks.get(request.taskId);
    switch (request.action) {
      case 'device_status': return { state, taskId: running?.taskId, taskName: running?.taskName, priority: running?.priority };
      case 'interrupt':
        if (!running || running.taskId !== request.taskId) return { status: 'rejected' };
        running.status = 'canceled';
        running = null;
        state = 'idle';
        return { status: 'interrupted' };
      case 'create': {
        if (!request.points?.length) return { status: 'rejected', reason: '缺少点位' };
        const taskId = randomUUID().slice(0, 8);
        tasks.set(taskId, { ...request, taskId, status: 'queued' });
        advance();
        return { taskId, status: tasks.get(taskId).status };
      }
      case 'status':
        return task ? { status: task.status, results: task.status === 'completed'
          ? task.points.map(p => `点位 ${p.pointId} 模拟检测完成`) : [] } : { status: 'unknown' };
      case 'cancel':
        if (!task || !['queued', 'running'].includes(task.status)) return { status: task?.status ?? 'unknown' };
        task.status = 'canceled';
        if (running === task) { running = null; state = 'idle'; }
        return { status: task.status };
      case 'alarms': return task ? { status: task.status, alarms: [] } : { status: 'unknown' };
      case 'images': {
        const points = task?.status === 'completed' ? task.points.slice().reverse() : [];
        const images = points.slice(0, request.limit).map(({ pointId }) => ({
          label: `模拟图片 ${pointId}`,
          url: 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="100"><rect width="240" height="100" fill="#c6e6de"/><text x="25" y="55">Simulated inspection</text></svg>')
        }));
        return { status: task?.status ?? 'unknown', images, total: points.length };
      }
      default: return { status: 'rejected', reason: '未知操作' };
    }
  }
  client.on('message', (_topic, bytes, packet) => {
    if (packet.retain) return;
    try {
      const request = JSON.parse(bytes.toString());
      if (!request.requestId) return;
      if (!responses.has(request.requestId)) {
        if (responses.size >= 1000) responses.delete(responses.keys().next().value);
        responses.set(request.requestId, request.expiresAt < Date.now()
          ? { status: 'rejected', reason: '模拟命令已过期' } : respond(request));
      }
      client.publish(replyTopic(id), JSON.stringify({ requestId: request.requestId, ...responses.get(request.requestId) }), { qos: 1 });
    } catch {
      // Malformed messages do not execute simulated operations.
    }
  });
  client.on('error', error => console.error('模拟狗:', error.message));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.end(true);
      reject(new Error('模拟狗连接超时。'));
    }, 6000);
    client.once('connect', () => client.subscribe(requestTopic(id), { qos: 1 }, error => {
      clearTimeout(timer);
      if (error) { client.end(true); reject(error); }
      else resolve();
    }));
  });
  const timer = setInterval(advance, 200);
  return async () => {
    clearInterval(timer);
    await client.endAsync(true);
  };
}

import { randomUUID } from 'node:crypto';
import mqtt from 'mqtt';
import { detectionCatalog } from './backend/catalog.js';
import { requestTopic, replyTopic, runEventTopic, taskEventTopic } from './backend/protocol/demo-adapter.js';

const detectionName = code => detectionCatalog[code]?.name ?? code;

// DEVICE_STUB: simulated device scheduling, outcomes, alarms and images. No real patrol occurs.
export async function startDog(url, id, initialState = 'idle', { profile = 'snake', scenario = 'normal' } = {}) {
  const client = mqtt.connect(url);
  const tasks = new Map();
  const responses = new Map();
  const oneOffRuns = new Map();
  let running;
  let state = scenario === 'returning' || scenario === 'charging' ? scenario : initialState;
  if (state === 'busy') {
    running = { taskId: 'existing-task', taskName: '模拟预置任务', priority: 'high', status: 'running', finishAt: Infinity };
    tasks.set(running.taskId, running);
  }
  const parseDetections = value => {
    if (Array.isArray(value)) return value.filter(Boolean);
    if (typeof value === 'string' && value.trim()) {
      return value.split(',').map(item => item.trim()).filter(Boolean);
    }
    return [];
  };
  const pointLabelOf = point => {
    if (Array.isArray(point?.point)) return `[${point.point.join(', ')}]`;
    return point?.point ?? point?.pointId ?? '';
  };
  const completedResults = task => {
    const stationResults = (task.points ?? []).map((point, index) => {
      const pointDetections = point?.detections !== undefined
        ? parseDetections(point.detections)
        : (point?.detection ? [point.detection] : []);
      const pointLabel = pointLabelOf(point);
      const label = pointLabel ? `第 ${index + 1} 站 ${pointLabel}` : `第 ${index + 1} 站`;
      return pointDetections.length
        ? `${label}模拟检测完成（${pointDetections.map(detectionName).join('、')}）`
        : `${label}模拟检测完成`;
    });
    const globalDetections = [...new Set(parseDetections(task.global_detections))];
    const alwaysOn = Object.values(detectionCatalog)
      .filter(item => item.enabled && item.scope === 'always_on')
      .map(item => item.name);
    const globalParts = [
      ...globalDetections.map(code => `${detectionName(code)}（全程）`),
      ...alwaysOn.map(name => `${name}（默认全程开启）`)
    ];
    if (globalParts.length) {
      stationResults.push(`全程检测摘要：${globalParts.join('、')}`);
    }
    return stationResults;
  };
  const scheduled = task => task.run_id && task.run_kind !== 'one_off';
  function report(task, reason) {
    client.publish(scheduled(task) ? runEventTopic(id) : taskEventTopic(id), JSON.stringify({
      ...(task.run_id && { run_id: task.run_id }), ...(!scheduled(task) && { taskId: task.taskId }), status: task.status, reason,
      ...(task.status === 'completed' && { results: completedResults(task) })
    }), { qos: 1 });
  }
  function describe(task) {
    const progress = task.status === 'queued' ? 0 : task.status === 'running' ? 45 : undefined;
    const payload = { device_task_id: task.taskId, status: task.status, platform_run_id: task.run_id,
      origin: task.taskId === 'existing-task' ? 'external' : scheduled(task) ? 'schedule' : 'platform',
      name: task.taskName, priority: task.priority, progress, started_at: task.started_at };
    if (scenario === 'priority_mismatch' && task.taskId !== 'existing-task') payload.priority = task.priority === 'high' ? 'normal' : 'high';
    if (scenario === 'missing_priority') delete payload.priority;
    if (task.taskId === 'existing-task' && ['minimal', 'partial'].includes(scenario)) {
      if (scenario === 'minimal') return { device_task_id: task.taskId, status: task.status };
      delete payload.priority;
      delete payload.progress;
    }
    if (scenario === 'invalid_fields') payload.progress = 'abc';
    return payload;
  }
  function statusResponse() {
    const reported = scenario === 'unknown_state' ? 'calibrating' : state;
    const current = running ? describe(running) : null;
    const queue = scenario === 'empty_queue' ? [] : [...tasks.values()].filter(task => task.status === 'queued').map(describe);
    const battery = id === 'dog-001' ? 86 : 72;
    if (profile === 'camel') {
      const rename = ({ device_task_id, platform_run_id, name, started_at, ...rest }) =>
        ({ taskId: device_task_id, runId: platform_run_id, taskName: name, startedAt: started_at, ...rest });
      return { deviceState: reported, batteryPercent: battery, pendingTasks: queue.map(rename),
        ...(scenario !== 'missing_current' && { currentTask: current && rename(current) }) };
    }
    return { state: reported, battery, pending_tasks: queue, ...(scenario !== 'missing_current' && { current_task: current }) };
  }
  function advance() {
    const now = Date.now();
    if (running?.finishAt <= now) {
      running.status = 'completed';
      report(running);
      running = null;
      state = 'idle';
    }
    if (state !== 'idle' && state !== 'busy') return;
    const priorities = { high: 0, normal: 1, low: 2 };
    const next = [...tasks.values()].filter(t => t.status === 'queued' && Date.parse(t.startAt) <= now)
      .sort((a, b) => priorities[a.priority] - priorities[b.priority])[0];
    if (!next || (running && priorities[next.priority] >= priorities[running.priority])) return;
    if (running) {
      running.status = 'canceled';
      report(running, '设备因高优先级任务中断了本次巡检');
    }
    next.status = 'running';
    next.started_at = new Date(now).toISOString();
    next.finishAt = now + 3000;
    running = next;
    state = 'busy';
    report(next);
  }
  function respond(request) {
    advance();
    const task = tasks.get(request.taskId);
    switch (request.action) {
      case 'device_status': return statusResponse();
      case 'device_alarms': return { status: 'ok', alarms: [] };
      case 'interrupt':
        if (!running || running.taskId !== request.taskId) return { status: 'rejected' };
        running.status = 'canceled';
        report(running);
        running = null;
        state = 'idle';
        return { status: 'interrupted' };
      case 'create': {
        if (!request.points?.length) return { status: 'rejected', reason: '缺少点位' };
        const provided = request.taskId ?? request.task_id;
        if (typeof provided === 'string' && provided) {
          if (tasks.has(provided)) return { taskId: provided, status: tasks.get(provided).status };
          if (request.is_daily === true) {
            // Device-native daily task: kept as 'accepted' (never queued) and repeated by the device itself.
            tasks.set(provided, { ...request, taskId: provided, status: 'accepted', executions: [], skippedDays: new Set() });
            return { taskId: provided, status: 'accepted' };
          }
          tasks.set(provided, { ...request, taskId: provided, status: 'queued' });
          advance();
          return { taskId: provided, status: tasks.get(provided).status };
        }
        const isOneOff = request.run_kind === 'one_off';
        const taskId = isOneOff ? oneOffRuns.get(request.run_id) ?? randomUUID().slice(0, 8) : request.run_id ?? randomUUID().slice(0, 8);
        if (request.run_id && tasks.has(taskId)) return { taskId, run_id: request.run_id, status: tasks.get(taskId).status };
        if (isOneOff && request.run_id) oneOffRuns.set(request.run_id, taskId);
        tasks.set(taskId, { ...request, taskId, status: 'queued' });
        advance();
        return { taskId, ...(request.run_id && { run_id: request.run_id }), status: tasks.get(taskId).status };
      }
      case 'cancel_pending': {
        if (typeof request.run_id !== 'string') return { status: 'rejected' };
        const previous = tasks.get(request.run_id);
        if (previous?.status === 'running') return { status: 'already_started', run_id: request.run_id };
        if (previous?.status === 'completed') return { status: 'completed', run_id: request.run_id };
        if (previous) previous.status = 'canceled';
        else tasks.set(request.run_id, { run_id: request.run_id, status: 'canceled' });
        return { status: 'cancelled', run_id: request.run_id };
      }
      case 'status':
        if (task?.is_daily) {
          const limit = Number.isInteger(request.limit) && request.limit >= 1 ? request.limit : 1;
          return { taskId: task.taskId, status: task.status, executions: task.executions.slice(-limit).reverse() };
        }
        return task ? { ...(task.run_id && { run_id: task.run_id }), status: task.status, results: task.status === 'completed'
          ? completedResults(task) : [], progress: task.status === 'completed' ? 100 : task.status === 'queued' ? 0
            : task.status === 'running' && Number.isFinite(task.finishAt) ? Math.round((1 - Math.max(0, task.finishAt - Date.now()) / 3000) * 100) : undefined }
          : { status: 'unknown' };
      case 'cancel':
        if (task?.is_daily && request.cancel_scope === 'once') {
          task.skippedDays.add(request.date ?? new Date().toISOString().slice(0, 10));
          return { taskId: task.taskId, status: 'canceled', cancel_scope: 'once' };
        }
        if (!task || !['queued', 'running'].includes(task.status)) return { status: task?.status ?? 'unknown' };
        task.status = 'canceled';
        if (running === task) { running = null; state = 'idle'; }
        report(task);
        return { status: task.status };
      case 'alarms': return task ? { status: task.status, alarms: [] } : { status: 'unknown' };
      case 'images': {
        const points = task?.status === 'completed' ? task.points.slice().reverse() : [];
        const images = points.slice(0, request.limit).map(point => ({
          label: `模拟图片 ${pointLabelOf(point)}`,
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
      if (scenario === 'offline' && request.action === 'device_status') return;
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

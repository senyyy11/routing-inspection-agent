import { randomUUID } from 'node:crypto';
import mqtt from 'mqtt';

export function deviceTopics(demo) {
  const prefix = demo ? 'inspection/demo' : 'inspection/v1';
  return {
    prefix,
    requestTopic: id => `${prefix}/${id}/requests`,
    replyTopic: id => `${prefix}/${id}/replies`,
    runEventTopic: id => `${prefix}/${id}/run-events`,
    taskEventTopic: id => `${prefix}/${id}/task-events`
  };
}
// Existing simulator callers use the internal namespace.
export const { prefix, requestTopic, replyTopic, runEventTopic, taskEventTopic } = deviceTopics(true);
const replyTimeout = 4000;
const maxReplyBytes = 1024 * 1024;
const mutations = new Set(['create', 'cancel', 'interrupt', 'cancel_pending']);

export class DeviceError extends Error {
  constructor(message, { notSent = false } = {}) {
    super(message);
    this.name = 'DeviceError';
    this.notSent = notSent;
  }
}

function validReply(action, result) {
  if (action === 'device_status') return Boolean(result && typeof result === 'object' && !Array.isArray(result));
  if (typeof result.status !== 'string') return false;
  for (const key of ['results', 'alarms']) {
    if (result[key] != null && (!Array.isArray(result[key]) || result[key].some(value => typeof value !== 'string'))) return false;
  }
  return result.images == null || (Array.isArray(result.images) && result.images.every(image => image
    && typeof image.url === 'string' && (image.label == null || typeof image.label === 'string')));
}

export async function openDevice(url, onRunEvent, onTaskEvent, { demo = true, ca, password } = {}) {
  const { prefix, requestTopic, replyTopic, taskEventTopic, runEventTopic } = deviceTopics(demo);
  const client = mqtt.connect(url, { protocolVersion: demo ? 4 : 5, ca, password, connectTimeout: 5000, queueQoSZero: false, resubscribe: false });
  client.on('error', error => console.error('MQTT:', error.code ?? error.name));
  const pending = new Map();
  const responseFilter = replyTopic('+');
  const filters = [responseFilter, ...(onRunEvent ? [runEventTopic('+')] : []), ...(onTaskEvent ? [taskEventTopic('+')] : [])];
  let ready = false;
  function disconnect() {
    ready = false;
    for (const request of pending.values()) request.finish(new DeviceError('MQTT 已断开，未取得设备回执。'));
  }
  client.on('close', disconnect);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.end(true);
      reject(new Error('无法连接 MQTT Broker。'));
    }, 7000);
    let starting = true;
    client.on('connect', () => client.subscribe(filters, { qos: 1 }, (error, granted) => {
      if (!client.connected && !error) return;
      clearTimeout(timer);
      ready = !error && filters.every(filter => granted?.some(item => item.topic === filter && item.qos <= 2));
      if (starting) {
        starting = false;
        if (ready) resolve();
        else {
          client.end(true);
          reject(new Error('MQTT 回执主题订阅未成功。'));
        }
      }
    }));
  });
  client.on('message', (topic, bytes, packet) => {
    if (packet.retain || bytes.length > maxReplyBytes) return;
    try {
      const result = JSON.parse(bytes.toString());
      if (!topic.startsWith(prefix + '/')) return;
      const deviceId = topic.slice(prefix.length + 1).split('/')[0];
      if (!deviceId) return;
      if (onRunEvent && topic === runEventTopic(deviceId) && validReply('status', result)) {
        void Promise.resolve().then(() => onRunEvent(deviceId, result))
          .catch(error => console.error('Run event:', error.code ?? error.name));
        return;
      }
      if (onTaskEvent && topic === taskEventTopic(deviceId) && typeof result?.taskId === 'string'
        && result.taskId.trim() && result.taskId.length <= 256 && validReply('status', result)) {
        void Promise.resolve().then(() => onTaskEvent(deviceId, result))
          .catch(error => console.error('Task event:', error.code ?? error.name));
        return;
      }
      const request = pending.get(result?.requestId);
      if (request && topic === replyTopic(request.deviceId)) {
        if (validReply(request.action, result) && (!request.taskId || result.taskId == null || result.taskId === request.taskId)) request.finish(null, result);
        else request.finish(new DeviceError('设备回执格式无效。'));
      }
    } catch {
      // Ignore malformed device traffic. The waiting request has a bounded timeout.
    }
  });
  let closing;
  return {
    isReady: () => ready && client.connected,
    close() {
      disconnect();
      return closing ??= client.endAsync(true);
    },
    async call(deviceId, action, data, { timeoutMs = replyTimeout } = {}) {
      if (!ready || !client.connected) throw new DeviceError('MQTT 通道未就绪，指令未发送。', { notSent: true });
      const requestId = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(new DeviceError('设备回执超时，执行状态未知。')), timeoutMs);
        function finish(error, result) {
          if (!pending.delete(requestId)) return;
          clearTimeout(timer);
          if (error) reject(error);
          else resolve(result);
        }
        pending.set(requestId, { deviceId, action, taskId: data?.taskId, finish });
        // Mutations wait for the business reply and must never be replayed by MQTT.js after reconnect.
        const qos = mutations.has(action) ? 0 : 1;
        try {
          const planned = action === 'create' && data?.run_id && data.run_kind !== 'one_off' ? Date.parse(data.startAt) : NaN;
          const expiresAt = Math.min(Date.now() + timeoutMs, Number.isFinite(planned) ? planned : Infinity);
          client.publish(requestTopic(deviceId), JSON.stringify({
            ...data, requestId, action, expiresAt
          }), { qos, retain: false }, error => {
            if (error) finish(new DeviceError('MQTT 发送失败，未取得设备回执。'));
          });
        } catch {
          finish(new DeviceError('MQTT 发送失败，未取得设备回执。'));
        }
      });
    }
  };
}

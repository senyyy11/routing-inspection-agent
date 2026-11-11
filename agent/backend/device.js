import { randomUUID } from 'node:crypto';
import mqtt from 'mqtt';

// DEVICE_STUB: topic names, payloads and QoS are provisional pending the real device contract.
export const prefix = 'inspection/demo';
export const requestTopic = id => `${prefix}/${id}/requests`;
export const replyTopic = id => `${prefix}/${id}/replies`;
const replyTimeout = 4000;
const maxReplyBytes = 1024 * 1024;
const mutations = new Set(['create', 'cancel', 'interrupt']);

export class DeviceError extends Error {
  constructor(message, { notSent = false } = {}) {
    super(message);
    this.name = 'DeviceError';
    this.notSent = notSent;
  }
}

function validReply(action, result) {
  if (action === 'device_status') return typeof result.state === 'string';
  if (typeof result.status !== 'string') return false;
  for (const key of ['results', 'alarms']) {
    if (result[key] != null && (!Array.isArray(result[key]) || result[key].some(value => typeof value !== 'string'))) return false;
  }
  return result.images == null || (Array.isArray(result.images) && result.images.every(image => image
    && typeof image.url === 'string' && (image.label == null || typeof image.label === 'string')));
}

export async function openDevice(url) {
  const client = mqtt.connect(url, { connectTimeout: 5000, queueQoSZero: false, resubscribe: false });
  client.on('error', error => console.error('MQTT:', error.code ?? error.name));
  const pending = new Map();
  const responseFilter = `${prefix}/+/replies`;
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
    client.on('connect', () => client.subscribe(responseFilter, { qos: 1 }, (error, granted) => {
      if (!client.connected && !error) return;
      clearTimeout(timer);
      ready = !error && granted?.[0]?.topic === responseFilter && granted[0].qos <= 2;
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
      const request = pending.get(result?.requestId);
      if (request && topic === replyTopic(request.deviceId)) {
        if (validReply(request.action, result)) request.finish(null, result);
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
    async call(deviceId, action, data) {
      if (!ready || !client.connected) throw new DeviceError('MQTT 通道未就绪，指令未发送。', { notSent: true });
      const requestId = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(new DeviceError('设备回执超时，执行状态未知。')), replyTimeout);
        function finish(error, result) {
          if (!pending.delete(requestId)) return;
          clearTimeout(timer);
          if (error) reject(error);
          else resolve(result);
        }
        pending.set(requestId, { deviceId, action, finish });
        // Mutations wait for the business reply and must never be replayed by MQTT.js after reconnect.
        const qos = mutations.has(action) ? 0 : 1;
        try {
          client.publish(requestTopic(deviceId), JSON.stringify({
            ...data, requestId, action, expiresAt: Date.now() + replyTimeout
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

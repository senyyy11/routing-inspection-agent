import { randomUUID } from 'node:crypto';
import mqtt from 'mqtt';

export const DEFAULT_REPLY_TIMEOUT_MS = 4000;
export const MAX_REPLY_BYTES = 1024 * 1024;

export const SUPPORTED_ACTIONS = Object.freeze([
  'device_status',
  'create',
  'status',
  'cancel',
  'cancel_pending',
  'device_alarms',
  'alarms',
  'images'
]);

export const RESERVED_ACTIONS = Object.freeze([
  'pause',
  'resume',
  'modify',
  'condition'
]);

export const MUTATION_ACTIONS = new Set([
  'create',
  'cancel',
  'interrupt',
  'cancel_pending',
  ...RESERVED_ACTIONS
]);

const ACTION_LABELS = Object.freeze({
  pause: '暂停任务',
  resume: '恢复任务',
  modify: '修改运行中任务',
  condition: '条件触发任务'
});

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

// Existing simulator callers use the internal demo namespace.
export const { prefix, requestTopic, replyTopic, runEventTopic, taskEventTopic } = deviceTopics(true);

export class DeviceError extends Error {
  constructor(message, { notSent = false, code } = {}) {
    super(message);
    this.name = 'DeviceError';
    this.notSent = notSent;
    if (code !== undefined) this.code = code;
  }
}

export function defaultCapabilities(overrides = {}) {
  const caps = {};
  for (const action of SUPPORTED_ACTIONS) caps[action] = true;
  for (const action of RESERVED_ACTIONS) caps[action] = false;
  for (const [action, enabled] of Object.entries(overrides)) {
    caps[action] = Boolean(enabled);
  }
  return Object.freeze(caps);
}

export function unsupportedActionError(action, mode = 'v1') {
  const label = ACTION_LABELS[action] ? `${ACTION_LABELS[action]}（${action}）` : String(action);
  return new DeviceError(`当前设备协议（${mode}）暂不支持 ${label}，指令未发送。`, {
    notSent: true,
    code: 'UNSUPPORTED_ACTION'
  });
}

export function qosForAction(action) {
  return MUTATION_ACTIONS.has(action) ? 0 : 1;
}

function formatWirePointId(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    const match = /^(\d+)-(\d+)$/.exec(value.trim());
    if (match) return [Number(match[1]), Number(match[2])];
  }
  return value;
}

function formatWireDetections(value) {
  if (Array.isArray(value)) {
    return value.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim()).join(',');
  }
  return typeof value === 'string' ? value.trim() : '';
}

function formatCreatePoint(point) {
  if (!point || typeof point !== 'object') return point;
  const { pointId, point: existingPoint, lat, lng, detections, ...rest } = point;
  const formatted = {};
  if (existingPoint !== undefined) {
    formatted.point = formatWirePointId(existingPoint);
  } else if (Number.isFinite(lng) && Number.isFinite(lat)) {
    formatted.point = [lng, lat];
  } else if (pointId !== undefined) {
    formatted.point = formatWirePointId(pointId);
  }
  if (detections !== undefined) {
    formatted.detections = formatWireDetections(detections);
  }
  return { ...formatted, ...rest };
}

function formatCreateData(data) {
  if (!data || typeof data !== 'object') return data;
  const formatted = { ...data };
  if (Array.isArray(data.points)) {
    formatted.points = data.points.map(formatCreatePoint);
  }
  if ('global_detections' in data) {
    formatted.global_detections = formatWireDetections(data.global_detections);
  }
  return formatted;
}

export function encodeRequest(action, data, { requestId = randomUUID(), timeoutMs = DEFAULT_REPLY_TIMEOUT_MS, now = Date.now() } = {}) {
  const legacyScheduled = action === 'create' && data?.run_id && data.run_kind !== 'one_off';
  const preDispatched = action === 'create' && data?.is_daily === false && Date.parse(data.startAt) > now;
  const planned = legacyScheduled || preDispatched ? Date.parse(data.startAt) : NaN;
  const expiresAt = Math.min(now + timeoutMs, Number.isFinite(planned) ? planned : Infinity);
  const wireData = action === 'create' ? formatCreateData(data) : data;
  const payload = { ...wireData, requestId, action, expiresAt };
  return {
    requestId,
    action,
    qos: qosForAction(action),
    retain: false,
    expiresAt,
    payload,
    json: JSON.stringify(payload)
  };
}

const textList = value => Array.isArray(value) && value.every(item => typeof item === 'string');
const validExecution = item => item && typeof item === 'object' && !Array.isArray(item) && typeof item.status === 'string'
  && (item.results == null || textList(item.results)) && (item.alarms == null || textList(item.alarms))
  && ['executed_at', 'started_at', 'finished_at', 'reason'].every(key => item[key] == null || typeof item[key] === 'string');

export function validReply(action, result) {
  if (action === 'device_status') return Boolean(result && typeof result === 'object' && !Array.isArray(result));
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  if (typeof result.status !== 'string') return false;
  for (const key of ['results', 'alarms']) {
    if (result[key] != null && (!Array.isArray(result[key]) || result[key].some(value => typeof value !== 'string'))) return false;
  }
  if (result.executions != null && (!Array.isArray(result.executions) || !result.executions.every(validExecution))) return false;
  return result.images == null || (Array.isArray(result.images) && result.images.every(image => image
    && typeof image.url === 'string' && (image.label == null || typeof image.label === 'string')));
}

export function decodeReply(action, result, { taskId } = {}) {
  const replied = result?.taskId ?? result?.task_id;
  if (!validReply(action, result) || (taskId && replied != null && replied !== taskId)) {
    throw new DeviceError('设备回执格式无效。');
  }
  return result;
}

export function isValidRunEvent(result) {
  return validReply('status', result);
}

export function isValidTaskEvent(result) {
  const id = result?.taskId ?? result?.task_id;
  return typeof id === 'string'
    && Boolean(id.trim())
    && id.length <= 256
    && validReply('status', result);
}

export function createProtocolAdapter({
  mode = 'v1',
  call,
  isReady = () => true,
  close = async () => {},
  capabilities: capabilityOverrides
} = {}) {
  if (typeof call !== 'function') {
    throw new TypeError('createProtocolAdapter requires a call function.');
  }
  const demo = mode === 'demo';
  const topics = deviceTopics(demo);
  const capabilities = defaultCapabilities(capabilityOverrides);
  const supports = action => Boolean(capabilities[action]);

  async function guardedCall(deviceId, action, data, options) {
    if (!supports(action) && action !== 'interrupt') {
      throw unsupportedActionError(action, mode);
    }
    return call(deviceId, action, data, options);
  }

  const adapter = {
    mode,
    topics,
    capabilities,
    supports,
    isReady: () => Boolean(isReady()),
    close: () => close(),
    call: guardedCall,

    status: (deviceId, options) => guardedCall(deviceId, 'device_status', undefined, options),
    create: (deviceId, command, options) => guardedCall(deviceId, 'create', command, options),
    cancel: (deviceId, taskId, options) => {
      const { cancel_scope, date, ...callOptions } = options ?? {};
      return guardedCall(deviceId, 'cancel', { taskId, ...(cancel_scope && { cancel_scope }), ...(date && { date }) },
        Object.keys(callOptions).length ? callOptions : undefined);
    },
    taskStatus: (deviceId, taskId, options) => {
      const { run_id, limit, ...callOptions } = options ?? {};
      return guardedCall(deviceId, 'status', { taskId, ...(limit != null && { limit }), ...(run_id != null && { run_id }) },
        Object.keys(callOptions).length ? callOptions : undefined);
    },
    alarms: (deviceId, taskId, options) => guardedCall(deviceId, 'alarms', { taskId }, options),
    images: (deviceId, taskId, limit = 1, options) => guardedCall(deviceId, 'images', { taskId, limit }, options),
    deviceAlarms: (deviceId, options) => guardedCall(deviceId, 'device_alarms', undefined, options),
    cancelPending: (deviceId, runId, options) => guardedCall(deviceId, 'cancel_pending', { run_id: runId }, options),

    // Task 2 reserved action slots: declared unsupported by default and rejected without MQTT publish.
    pause: (deviceId, taskId, options) => guardedCall(deviceId, 'pause', { taskId }, options),
    resume: (deviceId, taskId, options) => guardedCall(deviceId, 'resume', { taskId }, options),
    modify: (deviceId, taskId, patch, options) => guardedCall(deviceId, 'modify', { taskId, ...patch }, options),
    condition: (deviceId, spec, options) => guardedCall(deviceId, 'condition', spec, options),

    forDevice(deviceId) {
      return {
        deviceId,
        mode,
        capabilities,
        supports,
        isReady: adapter.isReady,
        status: options => adapter.status(deviceId, options),
        create: (command, options) => adapter.create(deviceId, command, options),
        cancel: (taskId, options) => adapter.cancel(deviceId, taskId, options),
        taskStatus: (taskId, options) => adapter.taskStatus(deviceId, taskId, options),
        alarms: (taskId, options) => adapter.alarms(deviceId, taskId, options),
        images: (taskId, limit = 1, options) => adapter.images(deviceId, taskId, limit, options),
        deviceAlarms: options => adapter.deviceAlarms(deviceId, options),
        cancelPending: (runId, options) => adapter.cancelPending(deviceId, runId, options),
        pause: (taskId, options) => adapter.pause(deviceId, taskId, options),
        resume: (taskId, options) => adapter.resume(deviceId, taskId, options),
        modify: (taskId, patch, options) => adapter.modify(deviceId, taskId, patch, options),
        condition: (spec, options) => adapter.condition(deviceId, spec, options)
      };
    }
  };

  return adapter;
}

export async function openMqttTransport({
  url,
  demo = true,
  mode = demo ? 'demo' : 'v1',
  protocolVersion = demo ? 4 : 5,
  onRunEvent,
  onTaskEvent,
  ca,
  password,
  connect = mqtt.connect,
  replyTimeoutMs = DEFAULT_REPLY_TIMEOUT_MS,
  capabilities
} = {}) {
  const { prefix: nsPrefix, requestTopic: toRequestTopic, replyTopic: toReplyTopic,
    taskEventTopic: toTaskEventTopic, runEventTopic: toRunEventTopic } = deviceTopics(demo);
  const client = connect(url, {
    protocolVersion,
    ca,
    password,
    connectTimeout: 5000,
    queueQoSZero: false,
    resubscribe: false
  });
  client.on('error', error => console.error('MQTT:', error.code ?? error.name));
  const pending = new Map();
  const responseFilter = toReplyTopic('+');
  const filters = [
    responseFilter,
    ...(onRunEvent ? [toRunEventTopic('+')] : []),
    ...(onTaskEvent ? [toTaskEventTopic('+')] : [])
  ];
  let ready = false;
  function disconnect() {
    ready = false;
    for (const request of pending.values()) {
      request.finish(new DeviceError('MQTT 已断开，未取得设备回执。'));
    }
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
    if (packet.retain || bytes.length > MAX_REPLY_BYTES) return;
    try {
      const result = JSON.parse(bytes.toString());
      if (!topic.startsWith(nsPrefix + '/')) return;
      const deviceId = topic.slice(nsPrefix.length + 1).split('/')[0];
      if (!deviceId) return;
      if (onRunEvent && topic === toRunEventTopic(deviceId) && isValidRunEvent(result)) {
        void Promise.resolve().then(() => onRunEvent(deviceId, result))
          .catch(error => console.error('Run event:', error.code ?? error.name));
        return;
      }
      if (onTaskEvent && topic === toTaskEventTopic(deviceId) && isValidTaskEvent(result)) {
        const event = result.taskId == null ? { ...result, taskId: result.task_id } : result;
        void Promise.resolve().then(() => onTaskEvent(deviceId, event))
          .catch(error => console.error('Task event:', error.code ?? error.name));
        return;
      }
      const request = pending.get(result?.requestId);
      if (request && topic === toReplyTopic(request.deviceId)) {
        try {
          const decoded = decodeReply(request.action, result, { taskId: request.taskId });
          request.finish(null, decoded);
        } catch (error) {
          request.finish(error);
        }
      }
    } catch {
      // Ignore malformed device traffic. The waiting request has a bounded timeout.
    }
  });

  let closing;
  const isReady = () => ready && client.connected;
  const close = () => {
    disconnect();
    return closing ??= client.endAsync(true);
  };

  async function rawCall(deviceId, action, data, { timeoutMs = replyTimeoutMs } = {}) {
    if (!ready || !client.connected) {
      throw new DeviceError('MQTT 通道未就绪，指令未发送。', { notSent: true });
    }
    const encoded = encodeRequest(action, data, { timeoutMs });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new DeviceError('设备回执超时，执行状态未知。')), timeoutMs);
      function finish(error, result) {
        if (!pending.delete(encoded.requestId)) return;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(result);
      }
      pending.set(encoded.requestId, { deviceId, action, taskId: data?.taskId, finish });
      // Mutations wait for the business reply and must never be replayed by MQTT.js after reconnect.
      try {
        client.publish(toRequestTopic(deviceId), encoded.json, { qos: encoded.qos, retain: encoded.retain }, error => {
          if (error) finish(new DeviceError('MQTT 发送失败，未取得设备回执。'));
        });
      } catch {
        finish(new DeviceError('MQTT 发送失败，未取得设备回执。'));
      }
    });
  }

  return createProtocolAdapter({
    mode,
    call: rawCall,
    isReady,
    close,
    capabilities
  });
}

export async function openDevice(url, onRunEvent, onTaskEvent, { demo = true, ca, password, connect, replyTimeoutMs, capabilities } = {}) {
  return openMqttTransport({
    url,
    demo,
    mode: demo ? 'demo' : 'v1',
    protocolVersion: demo ? 4 : 5,
    onRunEvent,
    onTaskEvent,
    ca,
    password,
    connect,
    replyTimeoutMs,
    capabilities
  });
}

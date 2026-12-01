import {
  DeviceError,
  createProtocolAdapter,
  defaultCapabilities,
  deviceTopics,
  encodeRequest,
  decodeReply,
  openMqttTransport
} from './adapter.js';

export const MQTT_V1_MODE = 'v1';
export const MQTT_V1_PROTOCOL_VERSION = 5;
export const mqttV1Topics = deviceTopics(false);
export const { prefix, requestTopic, replyTopic, runEventTopic, taskEventTopic } = mqttV1Topics;
export const mqttV1Capabilities = defaultCapabilities();

export { DeviceError, deviceTopics, encodeRequest, decodeReply };

export function createMqttV1Adapter({ call, isReady, close, capabilities } = {}) {
  return createProtocolAdapter({
    mode: MQTT_V1_MODE,
    call,
    isReady,
    close,
    capabilities: { ...mqttV1Capabilities, ...capabilities }
  });
}

export async function openMqttV1Device(url, onRunEvent, onTaskEvent, { ca, password, connect, replyTimeoutMs, capabilities } = {}) {
  return openMqttTransport({
    url,
    demo: false,
    mode: MQTT_V1_MODE,
    protocolVersion: MQTT_V1_PROTOCOL_VERSION,
    onRunEvent,
    onTaskEvent,
    ca,
    password,
    connect,
    replyTimeoutMs,
    capabilities
  });
}

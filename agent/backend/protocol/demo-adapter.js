import {
  DeviceError,
  createProtocolAdapter,
  defaultCapabilities,
  deviceTopics,
  encodeRequest,
  decodeReply,
  openMqttTransport
} from './adapter.js';

export const DEMO_MODE = 'demo';
export const DEMO_PROTOCOL_VERSION = 4;
export const demoTopics = deviceTopics(true);
export const { prefix, requestTopic, replyTopic, runEventTopic, taskEventTopic } = demoTopics;
export const demoCapabilities = defaultCapabilities();

export { DeviceError, deviceTopics, encodeRequest, decodeReply };

export function createDemoAdapter({ call, isReady, close, capabilities } = {}) {
  return createProtocolAdapter({
    mode: DEMO_MODE,
    call,
    isReady,
    close,
    capabilities: { ...demoCapabilities, ...capabilities }
  });
}

export async function openDemoDevice(url, onRunEvent, onTaskEvent, { connect, replyTimeoutMs, capabilities } = {}) {
  return openMqttTransport({
    url,
    demo: true,
    mode: DEMO_MODE,
    protocolVersion: DEMO_PROTOCOL_VERSION,
    onRunEvent,
    onTaskEvent,
    connect,
    replyTimeoutMs,
    capabilities
  });
}

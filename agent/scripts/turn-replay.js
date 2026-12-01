import { createAgent } from '../agent/pipeline.js';
import { createInterpreter } from '../llm/chat-client.js';
import { catalog as defaultCatalog } from '../backend/catalog.js';

export async function replayTurn(record) {
  if (record.replay?.action) throw new Error('离线重放仅支持模型对话回合，结构化操作请检查原始日志。');
  if (!record.replay?.session) throw new Error('记录缺少重放所需的会话快照。');
  const evidence = record.replay.evidence ?? [];
  const outputs = evidence.filter(item => item.event === 'model_output').map(item => item.detail.content);
  const catalog = record.replay.catalog ?? defaultCatalog;
  const responses = evidence.filter(item => item.event === 'device_response').map(item => item.detail);
  const events = [];
  const session = structuredClone(record.replay.session);
  const fetchOriginal = globalThis.fetch;
  let outputIndex = 0;
  globalThis.fetch = async () => {
    if (outputIndex >= outputs.length) throw new Error('重放用的模型输出已耗尽。');
    return Response.json({ model: record.model_call.model_id, choices: [{ message: { content: outputs[outputIndex++] } }] });
  };
  const callDevice = id => {
    const response = responses.find(item => item.deviceId === id && item.raw);
    if (!response) throw new Error('日志没有对应设备回执，离线重放停止读取。');
    return structuredClone(response.raw);
  };
  try {
    const interpret = createInterpreter(catalog, { MODEL_BASE_URL: 'https://offline.invalid', MODEL_NAME: record.model_call.model_id ?? 'offline-replay' });
    const reply = await createAgent(catalog, interpret)({
      session, text: record.user_text, history: [], tools: { deviceStatus: callDevice },
      trace: (event, detail) => events.push({ event, detail })
    });
    return { reply, session, evidence: events, outputs_consumed: outputIndex };
  } finally {
    globalThis.fetch = fetchOriginal;
  }
}

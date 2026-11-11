import { handle } from './workflow.js';

export function createAgent(catalog, interpret) {
  return async ({ session, text, history, tools, input, messageId, recall }) => {
    if (input) return handle(session, input, tools, catalog, messageId);
    const request = { session, text, history };
    let parsed = await interpret(request);
    if (parsed.input?.intent === 'recall') {
      const evidence = await recall?.(parsed.input);
      if (!evidence?.length) return { text: '没有找到明确的历史内容，请重新说明你指的是哪个点位或任务。' };
      parsed = await interpret({ ...request, evidence });
      if (parsed.input?.intent === 'recall') return { text: '历史内容仍无法确定，请重新说明你指的是哪个点位或任务。' };
    }
    if (parsed.error) return { text: parsed.error };
    const { input: intent, model, reply } = parsed;
    if (intent.intent === 'model_info') {
      const text = model?.reported
        ? `本轮模型服务返回的模型是 ${model.reported}。`
        : `本轮请求的模型是 ${model?.requested ?? '未知'}。服务未返回实际模型 ID。`;
      return { text, model };
    }
    const result = reply && intent.intent === 'unknown'
      ? { text: reply, kind: 'chat' }
      : await handle(session, intent, tools, catalog, messageId);
    return model ? { ...result, model } : result;
  };
}

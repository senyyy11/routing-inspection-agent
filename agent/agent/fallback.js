import { changePrompt, changeSlots } from './draft/task-draft.js';
import { queryHelp } from './query/readonly-query.js';

export function buildNeutralFallback(session, catalog, originalText, trace, reason = 'model_unknown', kind) {
  trace?.('fallback', { reason });
  if (session.taskDraft?.pending_change) return { ...changePrompt(session, catalog), readonly: true, fallbackReason: reason };
  const active = session.taskDraft || session.draftDeviceId || Object.keys(session.draft ?? {}).length;
  kind ??= active ? 'context' : 'intent';
  const choices = kind === 'slots'
    ? [['route', '路线'], ['execute_at', '时间'], ['target_device', '设备'], ['priority', '优先级']]
    : kind === 'mode' ? [['update', '修改当前草稿'], ['new', '新建任务']]
      : kind === 'no_draft' ? [['new', '新建任务']]
        : active ? [['update', '继续修改当前草稿'], ['query', '查询信息'], ['new', '新建任务']]
          : [['query', '查询信息'], ['task', '下发任务']];
  const fallback = { id: crypto.randomUUID(), draft_id: session.taskDraft?.draft_id ?? null,
    draft_version: session.taskDraft?.version ?? null, kind, originalText, reason };
  fallback.options = choices.map(([value, label]) => ({ label, action: {
    type: 'fallback_choice', fallback_id: fallback.id, draft_id: fallback.draft_id, value
  } }));
  session.fallback = fallback;
  const text = kind === 'slots' ? '想改哪一项？' : kind === 'mode' ? '修改当前草稿，还是新建任务？'
    : kind === 'no_draft' ? '当前没有可以修改的任务。要新建一个吗？' : active ? '你想做什么？' : '你是想查询信息，还是下发任务？';
  return { text, fallback: structuredClone(fallback), fallbackReason: reason };
}

export function resolveFallbackSelection(session, catalog, input, trace) {
  const fallback = session.fallback;
  const option = fallback?.options.find(item => item.action.value === input.value);
  if (!fallback || fallback.id !== input.fallback_id || fallback.draft_id !== input.draft_id
    || fallback.draft_id !== (session.taskDraft?.draft_id ?? null)
    || fallback.draft_version !== (session.taskDraft?.version ?? null) || fallback.selected || !option) {
    return { reply: { text: '这个选项已过期，请使用当前选项。', readonly: true } };
  }
  const selectedFallback = { id: fallback.id, label: option.label };
  fallback.selected = option.label;
  const originalText = fallback.originalText;
  if (changeSlots.includes(input.value)) {
    return { selectedFallback, originalText, input: { intent: 'create', mode: 'update', change_request: { slot: input.value } } };
  }
  if (input.value === 'update' && fallback.kind !== 'mode') {
    return { reply: { ...buildNeutralFallback(session, catalog, originalText, trace, fallback.reason, 'slots'), selectedFallback } };
  }
  return {
    selectedFallback, originalText,
    input: { intent: 'reinterpret', originalText, forced_intent: input.value === 'query' ? 'query' : 'task',
      ...(input.value !== 'query' && { forced_mode: input.value === 'update' ? 'update' : 'new' }) }
  };
}

const queryQuestions = {
  ambiguous_task_ref: '请说明要查设备正在执行的任务，还是指定一条历史任务。',
  ambiguous_device: '请说明要查询哪台设备。',
  missing_query_subject: '请说明要查询哪个对象。',
  missing_query_attribute: '请说明想查看这个对象的哪项信息。'
};

export function queryClarification(trace, reason, text = queryQuestions[reason] ?? queryHelp) {
  trace?.('query_reference', { status: 'need_clarification', reason, candidates: [] });
  trace?.('query_reader', { readers: [], status: 'need_clarification' });
  trace?.('query_reply', { text, template_fallback: true, renderer: 'template' });
  return { text, readonly: true };
}

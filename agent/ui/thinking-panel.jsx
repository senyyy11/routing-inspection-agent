import { useEffect, useId, useReducer } from 'react';

export const THINKING_KIND_LABELS = {
  recall: '召回',
  plan: '规划',
  tool: '工具',
  observe: '观察'
};

const VALID_KINDS = new Set(Object.keys(THINKING_KIND_LABELS));
const DEVICE_QUERY_PATTERN = /设备|电量|状态|告警|巡检状态|device|snapshot|alarm/iu;

export function normalizeThinkingStep(raw, fallbackIndex = 0) {
  const source = raw && typeof raw === 'object' && raw.step && typeof raw.step === 'object'
    ? raw.step
    : raw;
  if (!source || typeof source !== 'object') return null;

  const rawId = source.id;
  const id = typeof rawId === 'string' && rawId.trim()
    ? rawId.trim()
    : (typeof rawId === 'number' && Number.isFinite(rawId) ? String(rawId) : `step-${fallbackIndex + 1}`);
  const kind = VALID_KINDS.has(source.kind) ? source.kind : 'plan';
  const title = typeof source.title === 'string' ? source.title.trim() : '';
  const detail = typeof source.detail === 'string' ? source.detail.trim() : '';
  const elapsedMs = typeof source.elapsedMs === 'number' && Number.isFinite(source.elapsedMs) && source.elapsedMs >= 0
    ? source.elapsedMs
    : undefined;

  if (!title && !detail) return null;

  return {
    id,
    kind,
    title: title || THINKING_KIND_LABELS[kind],
    ...(detail ? { detail } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {})
  };
}

export function normalizeThinkingSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return [];
  const normalized = [];
  for (let index = 0; index < steps.length; index++) {
    const step = normalizeThinkingStep(steps[index], index);
    if (step) normalized.push(step);
  }
  return normalized;
}

export function upsertThinkingStep(steps = [], rawStep) {
  const list = Array.isArray(steps) ? steps : [];
  const step = normalizeThinkingStep(rawStep, list.length);
  if (!step) return list;

  const existingIndex = list.findIndex(item => item?.id === step.id);
  if (existingIndex === -1) return [...list, step];

  const merged = { ...list[existingIndex], ...step };
  return list.map((item, index) => (index === existingIndex ? merged : item));
}

export function applyAssistantStreamEvent(item, type, data, streamState = {}) {
  if (type === 'stage') {
    const text = typeof data?.text === 'string' ? data.text : '';
    return { item: { ...item, stage: text }, scroll: false };
  }
  if (type === 'model_reply') {
    return { item: { ...item, kind: 'chat' }, scroll: false };
  }
  if (type === 'thinking_step') {
    const thinkingSteps = upsertThinkingStep(item.thinkingSteps, data);
    if (thinkingSteps === item.thinkingSteps) return { item, scroll: false };
    return { item: { ...item, thinkingSteps }, scroll: true };
  }
  if (type === 'thinking_delta') {
    const chunk = typeof data === 'string' ? data : (typeof data?.text === 'string' ? data.text : '');
    if (!chunk) return { item, scroll: false };
    return { item: { ...item, thinkingText: (item.thinkingText ?? '') + chunk }, scroll: true };
  }
  if (type === 'answer_delta') {
    const chunk = typeof data === 'string' ? data : (typeof data?.text === 'string' ? data.text : '');
    if (!chunk) return { item, scroll: false, hasAnswerDelta: true };
    return { item: { ...item, text: (item.text ?? '') + chunk }, scroll: true, hasAnswerDelta: true };
  }
  if (type === 'delta') {
    if (streamState.hasAnswerDelta) return { item, scroll: false };
    const chunk = typeof data === 'string' ? data : (typeof data?.text === 'string' ? data.text : '');
    if (!chunk) return { item, scroll: false };
    return { item: { ...item, text: (item.text ?? '') + chunk }, scroll: true };
  }
  return { item, scroll: false };
}

export function finalizeAssistantReply(previousItem, data, clientKey) {
  const reply = data?.reply ?? {};
  const persistedSteps = Array.isArray(reply.thinkingSteps)
    ? normalizeThinkingSteps(reply.thinkingSteps)
    : (Array.isArray(previousItem?.thinkingSteps) && previousItem.thinkingSteps.length > 0
      ? normalizeThinkingSteps(previousItem.thinkingSteps)
      : undefined);
  const thinkingText = typeof reply.thinkingText === 'string'
    ? reply.thinkingText
    : (typeof previousItem?.thinkingText === 'string' && previousItem.thinkingText
      ? previousItem.thinkingText
      : undefined);

  const finalized = {
    ...reply,
    id: data?.assistantMessageId,
    clientKey,
    role: 'assistant',
    streaming: false
  };
  if (persistedSteps && persistedSteps.length > 0) finalized.thinkingSteps = persistedSteps;
  else if (Array.isArray(reply.thinkingSteps)) finalized.thinkingSteps = [];
  if (thinkingText) finalized.thinkingText = thinkingText;
  return finalized;
}

export function formatThinkingDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 100) return `${Math.round(ms)} 毫秒`;
  return `${(ms / 1000).toFixed(1)} 秒`;
}

function formatStepElapsed(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function computeThinkingStats(steps = []) {
  const normalized = normalizeThinkingSteps(steps);
  let recallCount = 0;
  let planCount = 0;
  let toolCount = 0;
  let observeCount = 0;
  let deviceQueryCount = 0;
  let elapsedMs = 0;

  for (const step of normalized) {
    if (step.kind === 'recall') recallCount++;
    else if (step.kind === 'plan') planCount++;
    else if (step.kind === 'tool') {
      toolCount++;
      if (DEVICE_QUERY_PATTERN.test(`${step.title} ${step.detail ?? ''}`)) deviceQueryCount++;
    } else if (step.kind === 'observe') observeCount++;

    if (typeof step.elapsedMs === 'number' && step.elapsedMs > elapsedMs) {
      elapsedMs = step.elapsedMs;
    }
  }

  return {
    totalSteps: normalized.length,
    recallCount,
    planCount,
    toolCount,
    observeCount,
    deviceQueryCount,
    otherToolCount: toolCount - deviceQueryCount,
    elapsedMs
  };
}

export function summarizeThinking(steps = [], { streaming = false, thinkingText = '' } = {}) {
  const stats = computeThinkingStats(steps);
  const hasThinkingText = typeof thinkingText === 'string' && thinkingText.trim().length > 0;
  if (stats.totalSteps === 0 && !hasThinkingText) return '';

  if (streaming) {
    return stats.totalSteps > 0 ? `正在思考 · 已进行 ${stats.totalSteps} 步` : '正在思考…';
  }

  const parts = [];
  if (stats.totalSteps > 0) parts.push(`已思考 ${stats.totalSteps} 步`);
  else parts.push('已完成思考');

  if (stats.recallCount > 0) parts.push(`语义匹配 ${stats.recallCount} 项`);
  if (stats.deviceQueryCount > 0) parts.push(`查询 ${stats.deviceQueryCount} 次设备`);
  if (stats.otherToolCount > 0) parts.push(`调用 ${stats.otherToolCount} 次工具`);

  const duration = formatThinkingDuration(stats.elapsedMs);
  if (duration) parts.push(`用时 ${duration}`);

  return parts.join(' · ');
}

export function createThinkingPanelState(streaming = false, defaultExpanded) {
  const isStreaming = Boolean(streaming);
  const expanded = typeof defaultExpanded === 'boolean' ? defaultExpanded : isStreaming;
  return { expanded, wasStreaming: isStreaming, userToggled: false };
}

export function transitionThinkingPanelState(state, { streaming, toggle = false } = {}) {
  const isStreaming = Boolean(streaming);
  if (toggle) {
    return { expanded: !state.expanded, wasStreaming: isStreaming, userToggled: true };
  }
  if (state.wasStreaming && !isStreaming) {
    return { expanded: false, wasStreaming: false, userToggled: false };
  }
  if (!state.wasStreaming && isStreaming) {
    return { expanded: true, wasStreaming: true, userToggled: false };
  }
  return state;
}

export function ThinkingPanel({ steps = [], thinkingText = '', streaming = false, defaultExpanded }) {
  const normalizedSteps = normalizeThinkingSteps(steps);
  const trimmedThinkingText = typeof thinkingText === 'string' ? thinkingText.trim() : '';
  const hasContent = normalizedSteps.length > 0 || trimmedThinkingText.length > 0;
  const bodyId = useId();
  const [panelState, dispatch] = useReducer(
    transitionThinkingPanelState,
    { streaming, defaultExpanded },
    ({ streaming: initialStreaming, defaultExpanded: initialExpanded }) =>
      createThinkingPanelState(initialStreaming, initialExpanded)
  );

  useEffect(() => {
    dispatch({ streaming: Boolean(streaming) });
  }, [streaming]);

  if (!hasContent) return null;

  const expanded = panelState.expanded;
  const summary = summarizeThinking(normalizedSteps, { streaming: Boolean(streaming), thinkingText: trimmedThinkingText });

  return <section
    className={'thinking-panel' + (expanded ? ' thinking-panel--expanded' : ' thinking-panel--collapsed') + (streaming ? ' thinking-panel--streaming' : '')}
    aria-label="思考过程"
    data-thinking-state={expanded ? 'expanded' : 'collapsed'}
  >
    <button
      type="button"
      className="thinking-toggle"
      aria-expanded={expanded}
      aria-controls={bodyId}
      onClick={() => dispatch({ streaming: Boolean(streaming), toggle: true })}
    >
      <span className={'thinking-indicator' + (streaming ? ' thinking-indicator--active' : '')} aria-hidden="true" />
      <span className="thinking-summary">{summary}</span>
      <span className="thinking-chevron" aria-hidden="true">{expanded ? '收起' : '展开'}</span>
    </button>
    {expanded && <div id={bodyId} className="thinking-body">
      {normalizedSteps.length > 0 && <ol className="thinking-steps">
        {normalizedSteps.map(step => <li key={step.id} className={'thinking-step thinking-step--' + step.kind} data-step-kind={step.kind}>
          <div className="thinking-step-head">
            <span className={'thinking-kind thinking-kind--' + step.kind}>{THINKING_KIND_LABELS[step.kind] ?? '思考'}</span>
            <span className="thinking-step-title">{step.title}</span>
            {typeof step.elapsedMs === 'number' && Number.isFinite(step.elapsedMs) &&
              <span className="thinking-step-time">{formatStepElapsed(step.elapsedMs)}</span>}
          </div>
          {step.detail && <p className="thinking-step-detail">{step.detail}</p>}
        </li>)}
      </ol>}
      {trimmedThinkingText && <div className="thinking-stream" role="note" aria-label="实时推理内容">
        <div className="thinking-stream-label">推理过程</div>
        <pre className="thinking-stream-text">{trimmedThinkingText}</pre>
      </div>}
    </div>}
  </section>;
}

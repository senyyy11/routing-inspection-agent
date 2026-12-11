import { sanitizeThinkingText } from './tools/registry.js';

const DEFAULT_MAX_STEPS = 4;
const ALLOWED_THINKING_MODES = new Set(['off', 'summary', 'full']);

function stableStringify(value) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function canonicalArgsKey(toolName, args = {}) {
  return `${String(toolName)}::${stableStringify(args ?? {})}`;
}

export function shouldUseSlowPath({ input, forcePath, config } = {}) {
  if (input && input.intent !== 'reinterpret') {
    return { slow: false, reasons: [] };
  }
  if (forcePath === 'fast' || config?.forcePath === 'fast') {
    return { slow: false, reasons: [] };
  }
  return { slow: true, reasons: ['unified_agent_loop'] };
}

function addMetricNumber(set, value) {
  if (value === null || value === undefined || value === '') return;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return;
  set.add(String(num));
  set.add(String(Math.round(num)));
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    set.add(value.trim());
  }
}

function collectMetricNumbersFromObject(value, metrics, contextHint = '') {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectMetricNumbersFromObject(item, metrics, contextHint);
    return;
  }
  for (const [key, val] of Object.entries(value)) {
    if (key === 'battery' || key === 'batteryPercent' || key === 'battery_percent') {
      addMetricNumber(metrics.battery, val);
    } else if (key === 'progress') {
      addMetricNumber(metrics.progress, val);
    } else if (key === 'alarms' && Array.isArray(val)) {
      addMetricNumber(metrics.alarms, val.length);
    } else if (key === 'alarmCount' || key === 'alarm_count') {
      addMetricNumber(metrics.alarms, val);
    } else if (key === 'images' && Array.isArray(val)) {
      addMetricNumber(metrics.images, val.length);
    } else if (key === 'imageCount' || key === 'image_count') {
      addMetricNumber(metrics.images, val);
    } else if (key === 'pendingCount' || key === 'pending_count') {
      addMetricNumber(metrics.pending, val);
    } else if ((key === 'pendingTasks' || key === 'pending_tasks') && Array.isArray(val)) {
      addMetricNumber(metrics.pending, val.length);
    } else if (key === 'total') {
      if (Array.isArray(value.images) || contextHint === 'images') addMetricNumber(metrics.images, val);
      if (Array.isArray(value.alarms) || contextHint === 'alarms') addMetricNumber(metrics.alarms, val);
    }
    if (val && typeof val === 'object') {
      collectMetricNumbersFromObject(val, metrics, contextHint);
    }
  }
}

function collectMetricNumbersFromSummary(summary, metrics) {
  if (typeof summary !== 'string' || !summary) return;
  for (const m of summary.matchAll(/电量[^\d]{0,6}(\d+(?:\.\d+)?)/g)) addMetricNumber(metrics.battery, m[1]);
  for (const m of summary.matchAll(/进度[^\d]{0,6}(\d+(?:\.\d+)?)/g)) addMetricNumber(metrics.progress, m[1]);
  for (const m of summary.matchAll(/告警[^\d]{0,6}(\d+)/g)) addMetricNumber(metrics.alarms, m[1]);
  for (const m of summary.matchAll(/(\d+)\s*条告警/g)) addMetricNumber(metrics.alarms, m[1]);
  for (const m of summary.matchAll(/(?:抓拍|图片)[^\d]{0,6}(\d+)\s*张/g)) addMetricNumber(metrics.images, m[1]);
  for (const m of summary.matchAll(/(\d+)\s*张(?:抓拍|图片)/g)) addMetricNumber(metrics.images, m[1]);
  for (const m of summary.matchAll(/(?:待执行|排队)[^\d]{0,6}(\d+)/g)) addMetricNumber(metrics.pending, m[1]);
}

const TELEMETRY_MENTION_RULES = Object.freeze([
  { metric: 'battery', regex: /(?:剩余)?电量(?:为|是|有|达|高达|剩余|约|约为|大约|目前|当前|还剩|还有|：|:|\s){0,6}(\d+(?:\.\d+)?)\s*%?/g },
  { metric: 'battery', regex: /(\d+(?:\.\d+)?)\s*%\s*(?:的)?(?:剩余)?电量/g },
  { metric: 'progress', regex: /(?:任务|巡检)?进度(?:为|是|达|已达|达到|约|约为|目前|当前|：|:|\s){0,6}(\d+(?:\.\d+)?)\s*%?/g },
  { metric: 'progress', regex: /已完成(?:约)?\s*(\d+(?:\.\d+)?)\s*%/g },
  { metric: 'alarms', regex: /(?:告警|报警)(?:记录|信息|数量|总数)?(?:为|是|有|共|共有|共计|检测到|发现|约|：|:|\s){0,6}(\d+)\s*(?:条|个|项|次)?/g },
  { metric: 'alarms', regex: /(\d+)\s*(?:条|个|项|次)\s*(?:设备|任务)?(?:告警|报警)/g },
  { metric: 'images', regex: /(?:抓拍|图片|照片)(?:数量|总数)?(?:为|是|有|共|共有|共计|：|:|\s){0,6}(\d+)\s*张/g },
  { metric: 'images', regex: /(\d+)\s*张\s*(?:抓拍|巡检)?(?:图片|照片|抓拍图)/g },
  { metric: 'pending', regex: /(?:待执行|排队中?)(?:任务)?(?:数|数量)?(?:为|是|有|共|共有|：|:|\s){0,6}(\d+)\s*(?:个|项|条)?/g },
  { metric: 'pending', regex: /(\d+)\s*(?:个|项|条)\s*(?:待执行|排队中?)任务/g }
]);

export function verifyNumericFacts(text, observations = []) {
  const str = String(text ?? '');
  const observedByMetric = {
    battery: new Set(),
    progress: new Set(),
    alarms: new Set(),
    images: new Set(),
    pending: new Set()
  };

  for (const obs of Array.isArray(observations) ? observations : []) {
    const payload = obs?.data ?? obs;
    const hint = obs?.args?.kind ?? (obs?.name === 'query_device_alarms' ? 'alarms' : '');
    collectMetricNumbersFromObject(payload, observedByMetric, hint);
    if (obs?.summary) collectMetricNumbersFromSummary(obs.summary, observedByMetric);
  }

  const mentions = [];
  for (const rule of TELEMETRY_MENTION_RULES) {
    for (const match of str.matchAll(rule.regex)) {
      mentions.push({ index: match.index ?? 0, metric: rule.metric, raw: match[1] });
    }
  }
  mentions.sort((a, b) => a.index - b.index);

  const ungrounded = [];
  for (const { metric, raw } of mentions) {
    const normalized = String(Number(raw));
    const allowed = observedByMetric[metric];
    if (!allowed.has(raw) && !allowed.has(normalized)) {
      ungrounded.push(raw);
    }
  }

  const observedNumbers = [
    ...new Set(Object.values(observedByMetric).flatMap(set => [...set]))
  ];

  return {
    valid: ungrounded.length === 0,
    ungroundedNumbers: [...new Set(ungrounded)],
    observedNumbers
  };
}

function buildDeterministicFallback(observations = [], identifiers = []) {
  const summaries = observations
    .filter(obs => obs && obs.summary)
    .map(obs => sanitizeThinkingText(obs.summary, identifiers))
    .filter(Boolean);
  if (summaries.length === 0) {
    return '已达到当前处理步数上限，暂未获取到完整信息。请明确你希望查询的设备、点位或任务。';
  }
  return `根据已查到的信息：${summaries.join('；')}。`;
}

function normalizeToolCalls(modelRes) {
  if (!modelRes || typeof modelRes !== 'object') return [];
  if (Array.isArray(modelRes.toolCalls)) return modelRes.toolCalls;
  if (Array.isArray(modelRes.tool_calls)) return modelRes.tool_calls;
  if (modelRes.toolCall && typeof modelRes.toolCall === 'object') return [modelRes.toolCall];
  return [];
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  throw signal.reason ?? Object.assign(new Error('已停止生成。'), { code: 'REQUEST_CANCELLED' });
}

export async function runAgentLoop({
  text = '',
  session = {},
  semantic = null,
  memory = null,
  registry = null,
  stepModel,
  streamReply,
  config = {},
  signal,
  onThinkingStep,
  onThinkingDelta,
  onAnswerDelta,
  trace,
  input,
  catalog,
  tools,
  recall,
  semanticMatcher
} = {}) {
  if (typeof stepModel !== 'function') {
    throw new TypeError('runAgentLoop requires a stepModel function.');
  }

  const maxSteps = Number.isSafeInteger(Number(config.maxSteps))
    ? Math.max(1, Math.min(8, Number(config.maxSteps)))
    : DEFAULT_MAX_STEPS;
  const thinkingMode = ALLOWED_THINKING_MODES.has(config.thinking) ? config.thinking : 'summary';
  const identifiers = [
    ...(catalog?.devices ?? []).map(d => d.id),
    ...(session?.tasks ?? []).map(t => t.id)
  ].filter(Boolean);

  const startedAt = Date.now();
  const thinkingSteps = [];
  let stepSeq = 0;

  function emitStep(kind, title, detail) {
    if (thinkingMode === 'off') return;
    const step = {
      id: `step-${++stepSeq}`,
      kind,
      title: sanitizeThinkingText(title, identifiers),
      detail: sanitizeThinkingText(detail ?? '', identifiers),
      elapsedMs: Date.now() - startedAt
    };
    thinkingSteps.push(step);
    onThinkingStep?.(step);
  }

  function emitThinkingDelta(chunk) {
    if (thinkingMode !== 'full' || typeof chunk !== 'string' || !chunk) return;
    const clean = sanitizeThinkingText(chunk, identifiers);
    if (clean) onThinkingDelta?.(clean);
  }

  throwIfAborted(signal);

  // Emit recall thinking step if semantic/L3 recall produced hits
  const intentCount = semantic?.intents?.length ?? 0;
  const pointCount = semantic?.points?.length ?? 0;
  const l3Count = memory?.recalledChunks?.length ?? 0;
  if (intentCount > 0 || pointCount > 0 || l3Count > 0) {
    const parts = [];
    if (intentCount > 0) parts.push(`候选意图 ${intentCount} 项`);
    if (pointCount > 0) parts.push(`点位线索 ${pointCount} 项`);
    if (l3Count > 0) parts.push(`历史记忆 ${l3Count} 条`);
    emitStep('recall', '语义与记忆召回', parts.join('，'));
  }

  const decision = config.forcePath === 'fast'
    ? { slow: false, reasons: [] }
    : config.forcePath === 'slow'
      ? { slow: true, reasons: ['unified_agent_loop', 'forced_slow'] }
      : shouldUseSlowPath({ input });

  let path = decision.slow ? 'unified' : 'fast';
  const availableTools = registry ? registry.describeForPrompt() : [];
  const observations = [];
  const toolCallLog = [];
  const seenToolCalls = new Set();

  let stepsUsed = 0;
  let finalResult = null;
  let stoppedReason = 'converged';
  let streamed = false;
  let factFallback = false;
  let ungroundedNumbers = [];

  for (let step = 1; step <= maxSteps; step++) {
    throwIfAborted(signal);
    stepsUsed = step;

    const modelRes = await stepModel({
      step,
      maxSteps,
      mode: path,
      text,
      session,
      semantic,
      memory,
      observations,
      availableTools,
      signal,
      onThinkingDelta: emitThinkingDelta
    });

    throwIfAborted(signal);

    if (modelRes === null && step === 1 && observations.length === 0) {
      stoppedReason = 'unconfigured';
      finalResult = null;
      break;
    }

    // Unified thinking extraction: prefer native reasoning_content, fallback to structured thought
    const nativeReasoning = modelRes?.reasoning_content ?? modelRes?.reasoning ?? '';
    const structuredThought = typeof modelRes?.thought === 'string' ? modelRes.thought.trim() : '';
    if (nativeReasoning && !modelRes?.reasoningStreamed) {
      emitThinkingDelta(nativeReasoning);
    }
    const planDetail = structuredThought || (typeof nativeReasoning === 'string' ? nativeReasoning.slice(0, 180) : '');
    if (planDetail) {
      emitStep('plan', step === 1 ? '分析请求与规划' : `第 ${step} 步规划`, planDetail);
    }

    const requestedCalls = normalizeToolCalls(modelRes);

    if (requestedCalls.length > 0 && registry) {
      if (path === 'fast') path = 'unified';
      let duplicateHit = false;

      for (const rawCall of requestedCalls) {
        throwIfAborted(signal);
        const toolName = rawCall?.name ?? rawCall?.tool;
        const toolArgs = rawCall?.args ?? rawCall?.arguments ?? {};
        const key = canonicalArgsKey(toolName, toolArgs);

        if (seenToolCalls.has(key)) {
          duplicateHit = true;
          stoppedReason = 'duplicate_tool_call';
          emitStep('observe', '终止重复调用', `工具 ${toolName} 收到相同参数，停止循环并基于已有信息收敛。`);
          trace?.('loop_duplicate_tool', { step, toolName });
          break;
        }
        seenToolCalls.add(key);

        emitStep('tool', `调用工具：${toolName}`, `执行只读/草稿工具 ${toolName}`);
        const exec = await registry.execute(toolName, toolArgs, {
          session,
          catalog,
          tools,
          recall,
          semanticMatcher,
          taskMemories: memory?.taskMemories,
          identifiers,
          signal
        });

        throwIfAborted(signal);

        toolCallLog.push({
          step,
          name: toolName,
          permission: exec.permission,
          ok: exec.ok,
          latencyMs: exec.latencyMs,
          truncated: exec.truncated,
          error: exec.error ?? null
        });
        observations.push({
          step,
          name: toolName,
          tool: toolName,
          args: toolArgs,
          ok: exec.ok,
          data: exec.data,
          summary: exec.summary,
          error: exec.error ?? null
        });
        emitStep('observe', `观察结果：${toolName}`, exec.summary);
      }

      if (duplicateHit) {
        break;
      }

      if (step >= maxSteps) {
        stoppedReason = 'max_steps';
        break;
      }

      continue;
    }

    // Model converged without requesting more tools
    finalResult = modelRes;
    stoppedReason = 'converged';
    break;
  }

  // Synthesize or fallback if loop exited without finalResult (duplicate guard or step exhaustion)
  const fallbackTemplate = buildDeterministicFallback(observations, identifiers);

  if (!finalResult && stoppedReason !== 'unconfigured') {
    if (typeof streamReply === 'function' && observations.length > 0) {
      throwIfAborted(signal);
      let buffered = '';
      const streamedRes = await streamReply({
        text,
        session,
        semantic,
        memory,
        observations,
        fallbackTemplate,
        stoppedReason,
        signal,
        onThinkingDelta: emitThinkingDelta,
        onAnswerDelta: delta => {
          buffered += delta;
          onAnswerDelta?.(delta);
        }
      });
      throwIfAborted(signal);
      const replyText = typeof streamedRes === 'string'
        ? streamedRes
        : (streamedRes?.text ?? streamedRes?.reply ?? buffered);
      streamed = Boolean(buffered.length > 0 || streamedRes?.streamed);
      finalResult = { text: replyText, synthesized: true };
    } else {
      finalResult = { text: fallbackTemplate, synthesized: false };
    }
  } else if (finalResult && typeof streamReply === 'function' && finalResult.streamable && !finalResult.reply) {
    throwIfAborted(signal);
    let buffered = '';
    const streamedRes = await streamReply({
      text,
      session,
      semantic,
      memory,
      observations,
      fallbackTemplate,
      stoppedReason,
      signal,
      onThinkingDelta: emitThinkingDelta,
      onAnswerDelta: delta => {
        buffered += delta;
        onAnswerDelta?.(delta);
      }
    });
    throwIfAborted(signal);
    const replyText = typeof streamedRes === 'string'
      ? streamedRes
      : (streamedRes?.text ?? streamedRes?.reply ?? buffered);
    streamed = Boolean(buffered.length > 0 || streamedRes?.streamed);
    finalResult = { ...finalResult, text: replyText, reply: replyText, synthesized: true };
  }

  // Numeric fact anti-hallucination verification for synthesized multi-source replies
  const candidateText = finalResult?.text ?? finalResult?.reply ?? '';
  if (!finalResult?.parsedIntent && observations.length > 0 && candidateText) {
    const check = verifyNumericFacts(candidateText, observations, { userText: text });
    if (!check.valid) {
      factFallback = true;
      ungroundedNumbers = check.ungroundedNumbers;
      trace?.('fact_fallback', { ungroundedNumbers: check.ungroundedNumbers });
      emitStep('observe', '事实核验回退', '回复中存在未在工具观察结果出现的数值，已回退确定性模板文本。');
      finalResult = {
        ...finalResult,
        text: fallbackTemplate,
        reply: fallbackTemplate,
        factFallback: true
      };
    }
  }

  if (stoppedReason !== 'unconfigured') {
    trace?.('agent_loop', {
      mode: path,
      steps: stepsUsed,
      toolCalls: toolCallLog.length,
      toolNames: toolCallLog.map(item => item.name),
      thinkingMode,
      stoppedReason,
      factFallback
    });
  }

  return {
    path,
    slowReasons: decision.reasons,
    steps: stepsUsed,
    toolCalls: toolCallLog,
    observations,
    thinkingSteps: thinkingMode === 'off' ? [] : thinkingSteps,
    thinkingMode,
    result: finalResult,
    streamed,
    factFallback,
    ungroundedNumbers,
    stoppedReason
  };
}

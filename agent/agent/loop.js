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

function collectObservedNumbers(value, out) {
  if (value === null || value === undefined) return;
  if (typeof value === 'number' && Number.isFinite(value)) {
    out.add(String(value));
    out.add(String(Math.round(value)));
    return;
  }
  if (typeof value === 'string') {
    for (const match of value.matchAll(/\d+(?:\.\d+)?/g)) {
      out.add(match[0]);
      const num = Number(match[0]);
      if (Number.isFinite(num)) out.add(String(num));
    }
    return;
  }
  if (Array.isArray(value)) {
    out.add(String(value.length));
    for (const item of value) collectObservedNumbers(item, out);
    return;
  }
  if (typeof value === 'object') {
    for (const val of Object.values(value)) {
      collectObservedNumbers(val, out);
    }
  }
}

function collectDerivedCounts(value, out) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    out.add(String(value.length));
    if (value.length === 0) return;
    const primitiveSet = new Set();
    const fieldSets = new Map();
    for (const item of value) {
      if (typeof item === 'string' && item.trim()) {
        primitiveSet.add(item.trim());
      } else if (typeof item === 'number' && Number.isFinite(item)) {
        primitiveSet.add(String(item));
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        for (const [key, val] of Object.entries(item)) {
          if (typeof val === 'string' && val.trim()) {
            let set = fieldSets.get(key);
            if (!set) {
              set = new Set();
              fieldSets.set(key, set);
            }
            set.add(val.trim());
          }
        }
        collectDerivedCounts(item, out);
      } else if (Array.isArray(item)) {
        collectDerivedCounts(item, out);
      }
    }
    if (primitiveSet.size > 0) out.add(String(primitiveSet.size));
    for (const set of fieldSets.values()) {
      if (set.size > 0) out.add(String(set.size));
    }
    return;
  }
  for (const val of Object.values(value)) {
    collectDerivedCounts(val, out);
  }
}

export function verifyNumericFacts(text, observations = [], { userText = '' } = {}) {
  const str = String(text ?? '');
  const observed = new Set();
  for (const obs of Array.isArray(observations) ? observations : []) {
    const payload = obs?.data ?? obs;
    collectObservedNumbers(payload, observed);
    collectDerivedCounts(payload, observed);
    if (obs?.summary) collectObservedNumbers(obs.summary, observed);
  }
  if (typeof userText === 'string' && userText) {
    collectObservedNumbers(userText, observed);
  }

  // Strip benign markdown bullet numbering at line starts (e.g. "1. ", "2) ")
  const cleaned = str.replace(/(?:^|\n)\s*\d+[.)、]\s+/g, '\n');
  const mentioned = [];
  for (const match of cleaned.matchAll(/\d+(?:\.\d+)?/g)) {
    mentioned.push(match[0]);
  }

  const ungrounded = [];
  for (const rawNum of mentioned) {
    const normalized = String(Number(rawNum));
    if (!observed.has(rawNum) && !observed.has(normalized)) {
      ungrounded.push(rawNum);
    }
  }

  return {
    valid: ungrounded.length === 0,
    ungroundedNumbers: [...new Set(ungrounded)],
    observedNumbers: [...observed]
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

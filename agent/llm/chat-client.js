import { assembleLoopSystemPrompt, assembleSystemPrompt } from './prompts/index.js';
import {
  ModelError,
  collectMentionSources,
  extractMentions,
  pointLabel,
  validateForcedConstraints,
  validateLoopStep,
  validateMentions,
  validateOutput
} from './output-validator.js';

export { ModelError } from './output-validator.js';

function rejectedRequest(status) {
  const hints = {
    400: '请检查模型 ID 和 JSON 输出模式是否受支持。',
    401: '请检查启动进程是否读取到有效的 API Key。',
    402: '请检查账户余额和 API Key 的额度。',
    403: '请检查 API Key 和模型的访问权限。',
    404: '请检查模型 ID 和模型 API 基础地址。',
    408: '模型服务处理超时。',
    429: '模型服务限流，请稍后再试。',
    502: '模型上游服务异常，请稍后再试。',
    503: '当前模型没有可用服务商，请稍后再试。'
  };
  return new ModelError(`MODEL_HTTP_${status}`, `模型服务返回 HTTP ${status}。${hints[status] ?? '请检查模型服务状态。'}`);
}

function resolveClientConfig(envOrConfig = {}) {
  if (envOrConfig?.model && typeof envOrConfig.model === 'object') {
    return {
      baseUrl: envOrConfig.model.baseUrl ?? '',
      modelName: envOrConfig.model.name ?? '',
      apiKey: envOrConfig.model.apiKey ?? '',
      siteTimeZone: envOrConfig.siteTimeZone ?? 'Asia/Shanghai'
    };
  }
  return {
    baseUrl: envOrConfig.MODEL_BASE_URL ?? envOrConfig.baseUrl ?? '',
    modelName: envOrConfig.MODEL_NAME ?? envOrConfig.modelName ?? '',
    apiKey: envOrConfig.MODEL_API_KEY ?? envOrConfig.apiKey ?? '',
    siteTimeZone: envOrConfig.SITE_TIME_ZONE ?? envOrConfig.siteTimeZone ?? 'Asia/Shanghai'
  };
}

function isDashScopeBaseUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) return false;
  try {
    const host = new URL(baseUrl.trim()).hostname.toLowerCase();
    return host === 'dashscope.aliyuncs.com'
      || host === 'dashscope-intl.aliyuncs.com'
      || host.endsWith('.dashscope.aliyuncs.com')
      || host.endsWith('.maas.aliyuncs.com');
  } catch {
    return false;
  }
}

export function createChatClient(envOrConfig, { fetch: fetchImpl = null, metrics, timeoutMs = 20000 } = {}) {
  const cfg = resolveClientConfig(envOrConfig);
  const disableThinkingOnJson = isDashScopeBaseUrl(cfg.baseUrl);
  return {
    isConfigured: () => Boolean(cfg.baseUrl),
    siteTimeZone: cfg.siteTimeZone,
    modelName: cfg.modelName,
    async complete({ messages, responseFormat = { type: 'json_object' }, signal: requestSignal, retried = false }) {
      const started = Date.now();
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout;
      const options = {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          ...(cfg.apiKey ? { Authorization: 'Bearer ' + cfg.apiKey } : {})
        },
        body: JSON.stringify({
          model: cfg.modelName,
          ...(responseFormat && { response_format: responseFormat }),
          ...(responseFormat && disableThinkingOnJson && { enable_thinking: false }),
          messages
        }),
        signal
      };
      let response;
      try {
        response = await (fetchImpl ?? globalThis.fetch)(cfg.baseUrl.replace(/\/$/, '') + '/chat/completions', options);
      } catch (error) {
        const latencyMs = Date.now() - started;
        if (requestSignal?.aborted) throw requestSignal.reason ?? error;
        const mapped = signal.aborted || error.name === 'TimeoutError'
          ? new ModelError('MODEL_TIMEOUT', '模型请求超时（20 秒），请稍后再试。')
          : new ModelError('MODEL_CONNECTION', '无法连接模型服务，请检查基础地址、网络或代理。');
        metrics?.recordModelCall({ latencyMs, ok: false, retried, errorCode: mapped.code });
        throw mapped;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        const mapped = rejectedRequest(response.status);
        metrics?.recordModelCall({ latencyMs: Date.now() - started, ok: false, retried, errorCode: mapped.code });
        throw mapped;
      }
      let payload;
      try {
        payload = await response.json();
      } catch (error) {
        const latencyMs = Date.now() - started;
        if (requestSignal?.aborted) throw requestSignal.reason ?? error;
        const mapped = signal.aborted || error.name === 'TimeoutError'
          ? new ModelError('MODEL_TIMEOUT', '模型请求超时（20 秒），请稍后再试。')
          : new ModelError('MODEL_RESPONSE', '模型接口返回的响应不是有效的 JSON。');
        metrics?.recordModelCall({ latencyMs, ok: false, retried, errorCode: mapped.code });
        throw mapped;
      }
      const latencyMs = Date.now() - started;
      if (payload?.error) {
        const status = Number(payload.error.code);
        const mapped = Number.isInteger(status) && status >= 400 && status <= 599
          ? rejectedRequest(status)
          : new ModelError('MODEL_UPSTREAM', '模型上游返回错误，请查看服务商的请求记录。');
        metrics?.recordModelCall({ latencyMs, ok: false, retried, errorCode: mapped.code });
        throw mapped;
      }
      const choice = payload?.choices?.[0];
      const content = choice?.message?.content;
      const reasoningContent = choice?.message?.reasoning_content ?? choice?.message?.reasoning ?? null;
      const model = { requested: cfg.modelName };
      if (typeof payload.model === 'string' && /^[\w.~:/+-]{1,160}$/.test(payload.model) && !payload.model.includes('://')) {
        model.reported = payload.model;
      }
      metrics?.recordModelCall({ latencyMs, ok: true, usage: payload?.usage, retried });
      return {
        content,
        reasoningContent: typeof reasoningContent === 'string' && reasoningContent.trim() ? reasoningContent : null,
        finishReason: choice?.finish_reason ?? null,
        model,
        usage: payload?.usage ?? null,
        latencyMs
      };
    },
    async stream({ messages, responseFormat = null, signal: requestSignal, retried = false, onThinkingDelta, onAnswerDelta }) {
      const started = Date.now();
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout;
      const options = {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
          ...(cfg.apiKey ? { Authorization: 'Bearer ' + cfg.apiKey } : {})
        },
        body: JSON.stringify({
          model: cfg.modelName,
          stream: true,
          stream_options: { include_usage: true },
          ...(responseFormat && { response_format: responseFormat }),
          messages
        }),
        signal
      };
      let response;
      try {
        response = await (fetchImpl ?? globalThis.fetch)(cfg.baseUrl.replace(/\/$/, '') + '/chat/completions', options);
      } catch (error) {
        const latencyMs = Date.now() - started;
        if (requestSignal?.aborted) throw requestSignal.reason ?? error;
        const mapped = signal.aborted || error.name === 'TimeoutError'
          ? new ModelError('MODEL_TIMEOUT', '模型请求超时（20 秒），请稍后再试。')
          : new ModelError('MODEL_CONNECTION', '无法连接模型服务，请检查基础地址、网络或代理。');
        metrics?.recordModelCall({ latencyMs, ok: false, retried, errorCode: mapped.code });
        throw mapped;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        const mapped = rejectedRequest(response.status);
        metrics?.recordModelCall({ latencyMs: Date.now() - started, ok: false, retried, errorCode: mapped.code });
        throw mapped;
      }

      const contentType = response.headers?.get?.('content-type') ?? '';
      if (!contentType.includes('text/event-stream') || !response.body?.getReader) {
        let payload;
        try {
          payload = await response.json();
        } catch (error) {
          const latencyMs = Date.now() - started;
          if (requestSignal?.aborted) throw requestSignal.reason ?? error;
          const mapped = signal.aborted || error.name === 'TimeoutError'
            ? new ModelError('MODEL_TIMEOUT', '模型请求超时（20 秒），请稍后再试。')
            : new ModelError('MODEL_RESPONSE', '模型接口返回的响应不是有效的 JSON。');
          metrics?.recordModelCall({ latencyMs, ok: false, retried, errorCode: mapped.code });
          throw mapped;
        }
        const latencyMs = Date.now() - started;
        if (payload?.error) {
          const status = Number(payload.error.code);
          const mapped = Number.isInteger(status) && status >= 400 && status <= 599
            ? rejectedRequest(status)
            : new ModelError('MODEL_UPSTREAM', '模型上游返回错误，请查看服务商的请求记录。');
          metrics?.recordModelCall({ latencyMs, ok: false, retried, errorCode: mapped.code });
          throw mapped;
        }
        const choice = payload?.choices?.[0];
        const content = typeof choice?.message?.content === 'string' ? choice.message.content : '';
        const reasoning = typeof (choice?.message?.reasoning_content ?? choice?.message?.reasoning) === 'string'
          ? (choice.message.reasoning_content ?? choice.message.reasoning) : '';
        if (reasoning) onThinkingDelta?.(reasoning);
        if (content) onAnswerDelta?.(content);
        const model = { requested: cfg.modelName };
        if (typeof payload.model === 'string' && /^[\w.~:/+-]{1,160}$/.test(payload.model) && !payload.model.includes('://')) {
          model.reported = payload.model;
        }
        metrics?.recordModelCall({ latencyMs, ok: true, usage: payload?.usage, retried });
        return {
          content,
          reasoningContent: reasoning || null,
          finishReason: choice?.finish_reason ?? null,
          model,
          usage: payload?.usage ?? null,
          latencyMs
        };
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let content = '';
      let reasoningContent = '';
      let finishReason = null;
      let usage = null;
      const model = { requested: cfg.modelName };

      const consumeLine = rawLine => {
        const line = rawLine.trim();
        if (!line || line.startsWith(':') || !line.startsWith('data:')) return false;
        const data = line.slice(5).trim();
        if (!data) return false;
        if (data === '[DONE]') return true;
        let parsed;
        try { parsed = JSON.parse(data); } catch { return false; }
        if (parsed?.error) {
          const status = Number(parsed.error.code);
          throw Number.isInteger(status) && status >= 400 && status <= 599
            ? rejectedRequest(status)
            : new ModelError('MODEL_UPSTREAM', '模型上游返回错误，请查看服务商的请求记录。');
        }
        if (typeof parsed.model === 'string' && /^[\w.~:/+-]{1,160}$/.test(parsed.model) && !parsed.model.includes('://')) {
          model.reported = parsed.model;
        }
        if (parsed.usage && typeof parsed.usage === 'object') usage = parsed.usage;
        const choice = parsed.choices?.[0];
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        const delta = choice?.delta;
        if (delta) {
          const rChunk = delta.reasoning_content ?? delta.reasoning;
          if (typeof rChunk === 'string' && rChunk) {
            reasoningContent += rChunk;
            onThinkingDelta?.(rChunk);
          }
          if (typeof delta.content === 'string' && delta.content) {
            content += delta.content;
            onAnswerDelta?.(delta.content);
          }
        }
        return false;
      };

      try {
        while (true) {
          if (requestSignal?.aborted) {
            await reader.cancel().catch(() => {});
            throw requestSignal.reason ?? new Error('Request cancelled');
          }
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          let finished = false;
          for (const line of lines) {
            if (consumeLine(line)) { finished = true; break; }
          }
          if (finished) {
            await reader.cancel().catch(() => {});
            break;
          }
        }
        const tail = buffer + decoder.decode();
        if (tail.trim()) {
          for (const line of tail.split(/\r?\n/)) {
            if (consumeLine(line)) break;
          }
        }
      } catch (error) {
        const latencyMs = Date.now() - started;
        if (requestSignal?.aborted) throw requestSignal.reason ?? error;
        const mapped = error instanceof ModelError ? error
          : (signal.aborted || error.name === 'TimeoutError'
            ? new ModelError('MODEL_TIMEOUT', '模型请求超时（20 秒），请稍后再试。')
            : new ModelError('MODEL_CONNECTION', '无法连接模型服务，请检查基础地址、网络或代理。'));
        metrics?.recordModelCall({ latencyMs, ok: false, retried, errorCode: mapped.code });
        throw mapped;
      }

      const latencyMs = Date.now() - started;
      metrics?.recordModelCall({ latencyMs, ok: true, usage, retried });
      return {
        content,
        reasoningContent: reasoningContent || null,
        finishReason,
        model,
        usage,
        latencyMs
      };
    }
  };
}

export function createStreamingChat(envOrConfig, { fetch: fetchImpl = null, metrics, timeoutMs = 20000 } = {}) {
  const client = createChatClient(envOrConfig, { fetch: fetchImpl, metrics, timeoutMs });
  async function stream({ messages, systemPrompt, text, history = [], signal, onThinkingDelta, onAnswerDelta } = {}) {
    if (!client.isConfigured()) {
      throw new ModelError('MODEL_UNCONFIGURED', '当前未配置模型。');
    }
    const finalMessages = Array.isArray(messages) && messages.length
      ? messages
      : [
        ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
        ...history.map(({ role, text: msgText, content }) => ({ role, content: msgText ?? content ?? '' })),
        ...(text ? [{ role: 'user', content: text }] : [])
      ];
    return client.stream({ messages: finalMessages, responseFormat: null, signal, onThinkingDelta, onAnswerDelta });
  }
  stream.isConfigured = () => client.isConfigured();
  stream.stream = stream;
  return stream;
}

function compactDraftContext(draft) {
  if (!draft) return draft;
  const { routeBindings, routeScopeArea, ...context } = draft;
  return context;
}

export function buildPendingCardContext(pending, now = Date.now()) {
  if (!pending || pending.state !== 'proposed') return null;
  if (typeof pending.id !== 'string' || !pending.id.trim()) return null;
  if (!Number.isFinite(pending.expiresAt) || pending.expiresAt <= now) return null;
  if (!['submit', 'cancel', 'schedule'].includes(pending.kind)) return null;
  const optionChoices = Array.isArray(pending.options)
    ? pending.options.map(option => option?.choice).filter(Boolean)
    : [];
  let allowedChoices;
  if (pending.kind === 'schedule') {
    allowedChoices = ['activate_schedule', 'dismiss'];
  } else if (pending.kind === 'cancel') {
    allowedChoices = ['cancel', 'dismiss'];
  } else if (pending.device_state_at_confirm?.state === 'unavailable') {
    allowedChoices = ['refresh', 'dismiss', ...(!pending.mayPreempt ? ['edit'] : [])];
  } else if (pending.mayPreempt) {
    allowedChoices = ['interrupt', 'clarify_preempt', 'dismiss'];
  } else {
    const base = optionChoices.length ? optionChoices : ['submit'];
    allowedChoices = [...new Set([...base, 'dismiss', 'edit'])];
  }
  return {
    id: pending.id,
    kind: pending.kind,
    deviceId: pending.deviceId ?? null,
    deviceName: pending.details?.device ?? null,
    mayPreempt: Boolean(pending.mayPreempt),
    deviceState: pending.device_state_at_confirm?.state ?? null,
    hint: pending.hint ?? null,
    allowedChoices,
    expiresInSec: Math.max(1, Math.ceil((pending.expiresAt - now) / 1000))
  };
}

function validateConfirmCardContext(result, pendingCard) {
  if (result?.intent !== 'confirm_card') return;
  if (!pendingCard) {
    throw new ModelError('MODEL_CONFIRM_CARD', '当前没有未过期的待确认卡片，不能输出 confirm_card。');
  }
  if (!pendingCard.allowedChoices.includes(result.choice)) {
    throw new ModelError(
      'MODEL_CONFIRM_CARD',
      `当前待确认卡片仅允许 choice 为 ${pendingCard.allowedChoices.join('/')}，不能输出 ${result.choice}。`
    );
  }
  if (result.card_id && result.card_id !== pendingCard.id) {
    throw new ModelError('MODEL_CONFIRM_CARD', `card_id 必须匹配当前待确认卡片 ${pendingCard.id}。`);
  }
}

function extractTaskMemoryTexts(taskMemList) {
  return (taskMemList ?? []).flatMap(entry => {
    const mem = entry?.memory ?? entry ?? {};
    const pts = (mem.params?.points ?? mem.points ?? []).map(p => (typeof p === 'string' ? p : p?.name)).filter(Boolean);
    return [...pts, ...(mem.results ?? []), ...(mem.alarms ?? [])].filter(v => typeof v === 'string');
  });
}

function buildModelCatalog(catalog) {
  if (!catalog) return undefined;
  return {
    devices: catalog.devices ?? [],
    detections: catalog.detections ?? {},
    ...(catalog.detectionCatalog && { detectionCatalog: catalog.detectionCatalog }),
    ...(Array.isArray(catalog.defaultRoutes) && {
      defaultRoutes: catalog.defaultRoutes.map(({ id, name, aliases }) => ({
        id,
        name,
        ...(Array.isArray(aliases) && aliases.length ? { aliases } : {})
      }))
    })
  };
}

function extractObservationMentionTexts(observations) {
  const texts = [];
  for (const obs of observations ?? []) {
    if (typeof obs?.summary === 'string' && obs.summary) texts.push(obs.summary);
    const data = obs?.data;
    if (!data || typeof data !== 'object') continue;
    for (const point of data.points ?? []) {
      if (typeof point === 'string') texts.push(point);
      else if (point && typeof point === 'object') {
        for (const field of [point.name, point.number, point.region, ...(Array.isArray(point.regions) ? point.regions : [])]) {
          if (typeof field === 'string' && field) texts.push(field);
        }
      }
    }
    for (const cand of data.candidates ?? []) {
      for (const field of [cand?.name, cand?.number, cand?.region, ...(Array.isArray(cand?.regions) ? cand.regions : [])]) {
        if (typeof field === 'string' && field) texts.push(field);
      }
    }
    for (const item of data.items ?? []) {
      if (typeof item?.text === 'string' && item.text) texts.push(item.text);
    }
    if (Array.isArray(data.memories)) {
      texts.push(...extractTaskMemoryTexts(data.memories));
    }
  }
  return texts;
}

function buildSampleHints(semanticContext) {
  const sampleHints = (semanticContext?.fewShots ?? []).slice(0, 3)
    .map(shot => {
      const rawOutput = shot.exampleOutput ?? shot.output;
      return `「${shot.text ?? shot.utterance ?? ''}」→${rawOutput ? JSON.stringify(rawOutput) : JSON.stringify({ intent: shot.intent })}`;
    })
    .join('；');
  return sampleHints ? ` 参考样例：${sampleHints}。` : '';
}

function fallbackReasonForError(error) {
  if (error?.code === 'MODEL_CLARIFY') return 'clarify_missing_about';
  if (['MODEL_ROUTE_EDIT', 'ROUTE_SELF_CONTRADICTION', 'ROUTE_INCONSISTENT'].includes(error?.code)) {
    return 'route_edit_invalid_after_retry';
  }
  return 'schema_invalid_after_retry';
}

export function createLoopPlanner(envOrConfig, { fetch: fetchImpl = null, metrics, timeoutMs = 20000, catalog: defaultCatalog } = {}) {
  const client = createChatClient(envOrConfig, { fetch: fetchImpl, metrics, timeoutMs });
  async function plan({
    text,
    session = {},
    history = [],
    evidence,
    catalog = defaultCatalog,
    regions,
    uiScopeArea,
    deviceContext,
    queryFocus,
    draftPointLabels,
    forced_intent,
    forced_mode,
    checkRoute,
    semanticContext = null,
    memoryContext = null,
    chatSummary: directChatSummary,
    taskMemories: directTaskMemories,
    recalledMemory: directRecalledMemory,
    archivedDrafts: directArchivedDrafts,
    observations = [],
    availableTools = null,
    toolsDescription = '',
    step = 1,
    maxSteps = 4,
    thinkingMode = 'summary',
    trace,
    signal,
    onThinkingDelta
  } = {}) {
    if (!client.isConfigured()) return null;
    const chatSummary = memoryContext?.chatSummary ?? directChatSummary ?? '';
    const taskMemList = Array.isArray(memoryContext?.taskMemories)
      ? memoryContext.taskMemories
      : (Array.isArray(directTaskMemories) ? directTaskMemories : []);
    const memoryRecalled = Array.isArray(memoryContext?.recalledChunks)
      ? memoryContext.recalledChunks
      : (Array.isArray(memoryContext?.recalledMemory)
        ? memoryContext.recalledMemory
        : (Array.isArray(directRecalledMemory) ? directRecalledMemory : []));
    const archivedDraftList = Array.isArray(memoryContext?.archivedDrafts)
      ? memoryContext.archivedDrafts
      : (Array.isArray(directArchivedDrafts) ? directArchivedDrafts : []);
    const hasMemory = Boolean(chatSummary || taskMemList.length || memoryRecalled.length || archivedDraftList.length);

    const prompt = assembleLoopSystemPrompt({
      semanticContext,
      session,
      forced_intent,
      forced_mode,
      hasMemory,
      availableTools,
      toolsDescription
    });
    if (semanticContext && step === 1) {
      trace?.('prompt_stats', {
        bytes: prompt.bytes,
        staticBytes: prompt.staticBytes,
        sections: prompt.sections,
        fewShotCount: prompt.fewShotCount
      });
    }

    const modelCatalog = buildModelCatalog(catalog);
    const pendingCard = buildPendingCardContext(session?.pending);
    const workingStateSummary = session?.workingState?.value && session.workingState.value !== 'idle'
      ? {
        state: session.workingState.value,
        ...(session.workingState.context?.suspendedTurns ? { suspendedTurns: session.workingState.context.suspendedTurns } : {}),
        ...(session.workingState.context?.lastDemoteReason ? { lastDemoteReason: session.workingState.context.lastDemoteReason } : {})
      }
      : null;
    const contextPayload = {
      step,
      maxSteps,
      ...(modelCatalog && { catalog: modelCatalog }),
      ...(regions && { regions }),
      uiScopeArea: uiScopeArea ?? null,
      deviceId: session?.deviceId ?? null,
      ...(deviceContext !== undefined && { deviceContext }),
      ...(queryFocus !== undefined && { queryFocus }),
      taskDraft: session?.taskDraft ?? null,
      ...(workingStateSummary && { workingState: workingStateSummary }),
      ...(pendingCard && { pendingCard }),
      ...(archivedDraftList.length ? { archivedDrafts: archivedDraftList } : {}),
      ...(forced_intent !== undefined && { forced_intent }),
      ...(forced_mode !== undefined && { forced_mode }),
      draft: compactDraftContext(session?.draft),
      draftDeviceId: session?.draftDeviceId,
      clarification: session?.clarification,
      scheduleDraft: session?.scheduleDraft && { ...session.scheduleDraft, params: compactDraftContext(session.scheduleDraft.params) },
      sourceFields: Object.keys(session?.draftSources ?? {}),
      phase: session?.phase,
      tasks: (session?.tasks ?? []).filter(task => task.taskId).slice(0, 30)
        .map(({ taskId, deviceId, status, summary }) => ({ taskId, deviceId, status, points: summary?.points, time: summary?.time })),
      observedTaskId: session?.observedTaskId,
      observedTaskDeviceId: session?.observedTaskDeviceId,
      ...(chatSummary ? { chatSummary } : {}),
      ...(taskMemList.length ? { taskMemories: taskMemList } : {}),
      ...(memoryRecalled.length ? {
        recalledMemory: memoryRecalled.map(item => (typeof item === 'string' ? item : { id: item.id, source: item.source, text: item.text }))
      } : {}),
      observations: (observations ?? []).map(obs => ({
        tool: obs.tool ?? obs.name,
        args: obs.args ?? {},
        ok: obs.ok,
        summary: obs.summary,
        data: obs.data,
        ...(obs.error ? { error: obs.error } : {})
      })),
      time: new Date().toISOString(),
      timeZone: client.siteTimeZone
    };
    const messages = [
      { role: 'system', content: prompt.text },
      { role: 'system', content: JSON.stringify(contextPayload) },
      ...(history ?? []).map(({ role, text: msgText, content }) => ({ role, content: msgText ?? content ?? '' })),
      ...(evidence ? [{ role: 'user', content: JSON.stringify({ recalledMessages: evidence.map(({ id, text: evText }) => ({ id, text: evText })) }) }] : []),
      { role: 'user', content: text ?? '' }
    ];

    for (let attempt = 1; attempt <= 2; attempt++) {
      let completion;
      try {
        completion = thinkingMode === 'full' && typeof onThinkingDelta === 'function'
          ? await client.stream({ messages, responseFormat: { type: 'json_object' }, signal, retried: attempt > 1, onThinkingDelta })
          : await client.complete({ messages, responseFormat: { type: 'json_object' }, signal, retried: attempt > 1 });
      } catch (error) {
        if (signal?.aborted || !(error instanceof ModelError)) throw error;
        console.warn('Loop planner model call failed:', session?.id ?? '-', error.code);
        return { action: 'error', error: error.message, code: error.code };
      }

      const { content, reasoningContent, finishReason, model, latencyMs, usage } = completion;
      trace?.('model_metadata', { attempt, step, modelId: model.reported ?? null, latency_ms: latencyMs, ...(usage && { usage }) });
      trace?.('model_output', { attempt, step, content: content ?? null });

      try {
        if (finishReason === 'length') throw new ModelError('MODEL_TRUNCATED', '模型输出被截断，未能得到完整规划。');
        if (typeof content !== 'string' || !content.trim()) throw new ModelError('MODEL_EMPTY', '规划模型未返回有效输出。');
        let parsed;
        try { parsed = JSON.parse(content); }
        catch { throw new ModelError('MODEL_JSON', '规划模型输出不是有效 JSON。'); }
        const stepResult = validateLoopStep(parsed);

        if (stepResult.action === 'tool_calls') {
          trace?.('model_validation', { attempt, step, valid: true, action: 'tool_calls', toolCount: stepResult.tool_calls.length });
          return {
            ...stepResult,
            reasoningContent,
            model,
            usage,
            latencyMs
          };
        }

        if (stepResult.action === 'finalize') {
          if (forced_mode) {
            throw new ModelError('MODEL_FORCED_MODE', `必须返回动作类意图，并遵守 forced_mode=${forced_mode}。`);
          }
          if (forced_intent && ['submit_task', 'create', 'task', 'schedule', 'create_schedule', 'update_schedule'].includes(forced_intent)) {
            throw new ModelError('MODEL_FORCED_INTENT', `必须遵守用户选择的 forced_intent=${forced_intent}。`);
          }
          trace?.('model_validation', { attempt, step, valid: true, action: 'finalize' });
          return {
            ...stepResult,
            reasoningContent,
            model,
            usage,
            latencyMs
          };
        }

        const result = stepResult.parsed;
        validateForcedConstraints(result, { forced_intent, forced_mode });
        validateConfirmCardContext(result, pendingCard);
        const { isEdit } = extractMentions(result);
        const taskMemoryTexts = extractTaskMemoryTexts(taskMemList);
        const observationTexts = extractObservationMentionTexts(observations);
        const mentionSources = collectMentionSources({
          text,
          evidence,
          history,
          draftPointLabels,
          isEdit,
          semanticContext,
          summary: chatSummary,
          recalledMemory: [...memoryRecalled, ...taskMemoryTexts, ...observationTexts]
        });
        validateMentions(result, mentionSources);
        const routeError = await checkRoute?.(result);
        if (routeError) throw new ModelError(routeError.code, routeError.text);
        trace?.('model_validation', { attempt, step, valid: true, action: 'intent', intent: result.intent });
        const reply = result.intent === 'chat' && typeof parsed.reply === 'string'
          ? pointLabel(parsed.reply.trim().slice(0, 300))
          : '';
        return {
          ...stepResult,
          parsed: result,
          reply,
          reasoningContent,
          model,
          usage,
          latencyMs
        };
      } catch (error) {
        const validation = { attempt, step, valid: false, code: error.code ?? 'MODEL_INTENT', error: error.message };
        trace?.('model_validation', validation);
        if (attempt === 2) {
          return {
            action: 'intent',
            thought: '',
            parsed: { intent: 'unknown' },
            reply: '',
            fallback_reason: fallbackReasonForError(error),
            reasoningContent,
            model,
            usage,
            latencyMs
          };
        }
        trace?.('model_retry', { attempt: 2, step, validation });
        if (typeof content === 'string' && content.trim()) messages.push({ role: 'assistant', content });
        const retryGuidance = buildSampleHints(semanticContext);
        messages.push({
          role: 'user',
          content: `输出校验失败（${error.code ?? 'MODEL_INTENT'}）：${error.message}${retryGuidance} 请按协议重新输出一个 JSON 对象（tool_calls / action:"finalize" / 标准意图 JSON）。动作请使用 submit_task 并填入已知字段；clarify 必须带 about 与 reason，不得用自由文本 question。`
        });
      }
    }
  }
  plan.isConfigured = () => client.isConfigured();
  return plan;
}

const DEFAULT_SUMMARY_PROMPT = [
  '你是巡检对话智能体的会话摘要器。请将「已有摘要」与「新增对话记录」合并为一段简洁准确的中文摘要。',
  '必须保留：已确认的任务参数（设备、路线、点位顺序、检测项、执行时间、次数、优先级）、已创建/执行的任务编号与状态、关键告警或结论、用户明确表达的偏好。',
  '不要编造事实，不要输出 JSON，仅输出纯文本摘要（不超过 600 字）。'
].join('\n');

export function createSummarizerFn(envOrConfig, { fetch: fetchImpl = null, metrics, timeoutMs = 15000 } = {}) {
  const client = createChatClient(envOrConfig, { fetch: fetchImpl, metrics, timeoutMs });
  async function summarize(previousSummary, deltaMessages, { signal, systemPrompt = DEFAULT_SUMMARY_PROMPT } = {}) {
    if (!client.isConfigured()) return null;
    const lines = (deltaMessages ?? []).map(msg => {
      const role = msg.role === 'assistant' ? '助手' : '用户';
      const content = typeof msg.text === 'string' ? msg.text : (msg.body?.text ?? msg.content ?? '');
      return `${role}：${String(content).trim()}`;
    }).filter(Boolean);
    if (!lines.length) return previousSummary || '';
    const userContent = [
      previousSummary ? `【已有摘要】\n${previousSummary}` : '【已有摘要】\n（无）',
      `【新增对话】\n${lines.join('\n')}`
    ].join('\n\n');
    const completion = await client.complete({
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent }
      ],
      responseFormat: null,
      signal
    });
    const text = typeof completion.content === 'string' ? completion.content.trim() : '';
    if (!text) throw new ModelError('MODEL_EMPTY', '摘要模型未返回有效文本。');
    return text;
  }
  summarize.enabled = client.isConfigured();
  return summarize;
}

export function createInterpreter(catalog, envOrConfig, { fetch: fetchImpl = null, metrics } = {}) {
  const modelCatalog = buildModelCatalog(catalog);
  const client = createChatClient(envOrConfig, { fetch: fetchImpl, metrics });
  return async function interpret(request) {
    if (!client.isConfigured()) return { error: '当前未配置模型，自由文本暂不可用。你仍可使用页面上的明确操作。' };
    try {
      return await requestModel(request, modelCatalog, client);
    } catch (error) {
      if (!(error instanceof ModelError)) throw error;
      console.warn('Model interpretation failed:', request.session.id ?? '-', error.code);
      return { error: error.message, code: error.code };
    }
  };
}

async function requestModel({
  text, session, history, evidence, deviceContext, regions, uiScopeArea, trace, queryFocus, forced_intent, forced_mode,
  draftPointLabels, checkRoute, semanticContext, chatSummary, taskMemories, recalledMemory, archivedDrafts, signal: requestSignal
}, catalog, client) {
  const draftContext = draft => {
    if (!draft) return draft;
    const { routeBindings, routeScopeArea, ...context } = draft;
    return context;
  };
  const memoryRecalled = Array.isArray(recalledMemory) ? recalledMemory : [];
  const taskMemList = Array.isArray(taskMemories) ? taskMemories : [];
  const archivedDraftList = Array.isArray(archivedDrafts) ? archivedDrafts : [];
  const hasMemory = Boolean(chatSummary || taskMemList.length || memoryRecalled.length || archivedDraftList.length);
  const prompt = assembleSystemPrompt({ semanticContext, session, forced_intent, forced_mode, hasMemory });
  if (semanticContext) {
    trace?.('prompt_stats', {
      bytes: prompt.bytes,
      staticBytes: prompt.staticBytes,
      sections: prompt.sections,
      fewShotCount: prompt.fewShotCount
    });
  }
  const pendingCard = buildPendingCardContext(session?.pending);
  const workingStateSummary = session?.workingState?.value && session.workingState.value !== 'idle'
    ? {
      state: session.workingState.value,
      ...(session.workingState.context?.suspendedTurns ? { suspendedTurns: session.workingState.context.suspendedTurns } : {}),
      ...(session.workingState.context?.lastDemoteReason ? { lastDemoteReason: session.workingState.context.lastDemoteReason } : {})
    }
    : null;
  const messages = [
    { role: 'system', content: prompt.text },
    {
      role: 'system',
      content: JSON.stringify({
        catalog,
        regions,
        uiScopeArea: uiScopeArea ?? null,
        deviceId: session.deviceId,
        deviceContext,
        queryFocus,
        taskDraft: session.taskDraft,
        ...(workingStateSummary && { workingState: workingStateSummary }),
        ...(pendingCard && { pendingCard }),
        ...(archivedDraftList.length ? { archivedDrafts: archivedDraftList } : {}),
        forced_intent,
        forced_mode,
        draft: draftContext(session.draft),
        draftDeviceId: session.draftDeviceId,
        clarification: session.clarification,
        scheduleDraft: session.scheduleDraft && { ...session.scheduleDraft, params: draftContext(session.scheduleDraft.params) },
        sourceFields: Object.keys(session.draftSources ?? {}),
        phase: session.phase,
        tasks: (session.tasks ?? []).filter(task => task.taskId).slice(0, 30)
          .map(({ taskId, deviceId, status, summary }) => ({ taskId, deviceId, status, points: summary?.points, time: summary?.time })),
        observedTaskId: session.observedTaskId,
        observedTaskDeviceId: session.observedTaskDeviceId,
        ...(chatSummary ? { chatSummary } : {}),
        ...(taskMemList.length ? { taskMemories: taskMemList } : {}),
        ...(memoryRecalled.length ? { recalledMemory: memoryRecalled.map(item => (typeof item === 'string' ? item : { id: item.id, source: item.source, text: item.text })) } : {}),
        time: new Date().toISOString(),
        timeZone: client.siteTimeZone
      })
    },
    ...(history ?? []).map(({ role, text }) => ({ role, content: text })),
    ...(evidence ? [{ role: 'user', content: JSON.stringify({ recalledMessages: evidence.map(({ id, text }) => ({ id, text })) }) }] : []),
    { role: 'user', content: text }
  ];

  for (let attempt = 1; attempt <= 2; attempt++) {
    const completion = await client.complete({ messages, signal: requestSignal, retried: attempt > 1 });
    const { content, reasoningContent, finishReason, model, latencyMs, usage } = completion;
    trace?.('model_metadata', { attempt, modelId: model.reported ?? null, latency_ms: latencyMs, ...(usage && { usage }) });
    trace?.('model_output', { attempt, content: content ?? null });
    try {
      if (finishReason === 'length') throw new ModelError('MODEL_TRUNCATED', '模型输出被截断，未能得到完整意图。');
      if (typeof content !== 'string' || !content.trim()) throw new ModelError('MODEL_EMPTY', '模型未返回可用文本。');
      let parsed;
      try { parsed = JSON.parse(content); }
      catch { throw new ModelError('MODEL_JSON', '模型文本必须是有效的 JSON 对象。'); }
      const result = validateOutput(parsed);
      validateForcedConstraints(result, { forced_intent, forced_mode });
      validateConfirmCardContext(result, pendingCard);
      const { isEdit } = extractMentions(result);
      const taskMemoryTexts = taskMemList.flatMap(entry => {
        const mem = entry?.memory ?? entry ?? {};
        const pts = (mem.params?.points ?? mem.points ?? []).map(p => (typeof p === 'string' ? p : p?.name)).filter(Boolean);
        return [...pts, ...(mem.results ?? []), ...(mem.alarms ?? [])].filter(v => typeof v === 'string');
      });
      const mentionSources = collectMentionSources({
        text,
        evidence,
        history,
        draftPointLabels,
        isEdit,
        semanticContext,
        summary: chatSummary ?? '',
        recalledMemory: [...memoryRecalled, ...taskMemoryTexts]
      });
      validateMentions(result, mentionSources);
      const routeError = await checkRoute?.(result);
      if (routeError) throw new ModelError(routeError.code, routeError.text);
      trace?.('model_validation', { attempt, valid: true, intent: result.intent });
      const reply = result.intent === 'chat' && typeof parsed.reply === 'string' ? pointLabel(parsed.reply.trim().slice(0, 300)) : '';
      const thought = result.thought;
      return {
        input: result,
        model,
        reply,
        ...(thought && { thought }),
        ...(reasoningContent && { reasoningContent }),
        ...(usage && { usage })
      };
    } catch (error) {
      const validation = { attempt, valid: false, code: error.code ?? 'MODEL_INTENT', error: error.message };
      trace?.('model_validation', validation);
      if (attempt === 2) {
        const reason = error.code === 'MODEL_CLARIFY' ? 'clarify_missing_about'
          : ['MODEL_ROUTE_EDIT', 'ROUTE_SELF_CONTRADICTION', 'ROUTE_INCONSISTENT'].includes(error.code)
            ? 'route_edit_invalid_after_retry' : 'schema_invalid_after_retry';
        return { input: { intent: 'unknown' }, fallback_reason: reason };
      }
      trace?.('model_retry', { attempt: 2, validation });
      if (typeof content === 'string' && content.trim()) messages.push({ role: 'assistant', content });
      const sampleHints = (semanticContext?.fewShots ?? []).slice(0, 3)
        .map(shot => {
          const rawOutput = shot.exampleOutput ?? shot.output;
          return `「${shot.text ?? shot.utterance ?? ''}」→${rawOutput ? JSON.stringify(rawOutput) : JSON.stringify({ intent: shot.intent })}`;
        })
        .join('；');
      const retryGuidance = sampleHints ? ` 参考样例：${sampleHints}。` : '';
      messages.push({
        role: 'user',
        content: `输出校验失败（${error.code ?? 'MODEL_INTENT'}）：${error.message}${retryGuidance} 请按 schema 重新输出一个 JSON 对象。动作请使用 submit_task 并填入已知字段；clarify 必须带 about 与 reason，不得用自由文本 question。`
      });
    }
  }
}

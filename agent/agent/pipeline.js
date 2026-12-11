import {
  draftPrompt,
  errorPrompt,
  changePrompt,
  changeSlots,
  slotFields,
  mergeTaskDraft,
  invalidateDraftCard,
  applyFollowUpDefaults,
  recordClarifyPrompt,
  resetClarifyPrompt,
  followUpHint,
  clearDefaultNotice,
  MAX_CLARIFY_PROMPTS
} from './draft/task-draft.js';
import { stopPhrases } from './inspection-skill.js';
import { handle, withSelectedPoint, prepareInspection, planRouteEdit, routeEditError } from './draft/workflow.js';
import { resolveDeviceScope } from './device-scope.js';
import { expandRoute, explicitPointName, migrateRoute } from './route/route-selector.js';
import { legacyQuery, readQueries, validateQueries } from './query/readonly-query.js';
import { buildNeutralFallback, queryClarification, resolveFallbackSelection } from './fallback.js';
import { resolveLocation } from './semantic/location-resolver.js';
import { createToolRegistry, sanitizeThinkingText } from './tools/registry.js';
import { registerBuiltinTools } from './tools/builtin.js';
import { runAgentLoop } from './loop.js';
import { recordOffTopicTurn, restoreLatestArchivedDraft, selectArchivedDraftsForContext } from './memory/working-state.js';

function collectPointMentions(intent) {
  if (!intent || typeof intent !== 'object') return [];
  const mentions = [];
  const route = intent.route ?? intent.known_slots?.route;
  if (route?.selectors) {
    for (const selector of route.selectors) {
      for (const item of selector.points ?? []) {
        const name = explicitPointName(item);
        if (typeof name === 'string' && name.trim()) mentions.push(name.trim());
      }
    }
    for (const excluded of route.exclude ?? []) {
      if (typeof excluded === 'string' && excluded.trim()) mentions.push(excluded.trim());
    }
  }
  if (intent.intent === 'resolve_location' && Array.isArray(intent.queries)) {
    for (const q of intent.queries) if (typeof q === 'string' && q.trim()) mentions.push(q.trim());
  }
  if (intent.intent === 'query' && Array.isArray(intent.queries)) {
    for (const q of intent.queries) {
      if (q.subject === 'point' && q.ref?.kind === 'named' && typeof q.ref.value === 'string' && q.ref.value.trim()) {
        mentions.push(q.ref.value.trim());
      }
    }
  }
  return [...new Set(mentions)];
}

export function createAgent(defaultCatalog, interpret, schedules, {
  semanticMatcher,
  loopPlanner,
  streamingChat,
  agentConfig,
  toolRegistry
} = {}) {
  const registry = toolRegistry ?? ((loopPlanner || agentConfig) ? (() => {
    const r = createToolRegistry();
    registerBuiltinTools(r, { catalog: defaultCatalog, schedules });
    return r;
  })() : null);

  return async ({ session, text, history, tools, input, messageId, recall, deviceContext, uiScopeArea, trace,
    queryFocus, setQueryFocus, catalog = defaultCatalog, chatSummary, taskMemories, recalledChunks, archivedDrafts, memoryStore,
    onThinkingStep, onThinkingDelta, onAnswerDelta, signal }) => {
    tools = { ...tools, queryFocus, trace };
    let originalText = input?.intent === 'reinterpret' ? input.originalText : text;
    let selectedFallback;
    const neutral = (reason = 'model_unknown', kind) => buildNeutralFallback(session, catalog, originalText, trace, reason, kind);
    const complete = result => {
      if (result.fallbackReason) return neutral(result.fallbackReason, result.fallbackReason === 'draft_mode_missing' ? 'mode' : undefined);
      if (result.clarificationChoice) return neutral('draft_mode_missing', 'mode');
      return selectedFallback ? { ...result, readonly: false, selectedFallback } : result;
    };
    if (input?.intent === 'fallback_choice') {
      const resolved = resolveFallbackSelection(session, catalog, input, trace);
      if (resolved.reply) return resolved.reply;
      selectedFallback = resolved.selectedFallback;
      originalText = resolved.originalText;
      input = resolved.input;
    }
    const dispatchQuery = (intent, fromUi = false, model) => {
      const mapped = intent.intent === 'query' ? { queries: validateQueries(intent.queries, fromUi), legacy: fromUi ? intent.queryContext : undefined }
        : legacyQuery(intent);
      if (!mapped) return null;
      if (!mapped.queries) return queryClarification(trace, 'invalid_query');
      return readQueries(mapped.queries, { session, text, tools, catalog, scheduleService: schedules, zone: schedules?.siteTimeZone,
        uiScopeArea, trace, queryFocus, setQueryFocus, model }, mapped.legacy)
        .catch(error => {
          trace?.('query_error', { code: error.code ?? error.name });
          return queryClarification(trace, 'query_read_failed', '暂时无法读取所查询的信息，请稍后重试。');
        });
    };
    if (input?.intent === 'route_edit_choice') {
      const pending = session.pendingRouteEdit;
      if (!pending || pending.id !== input.pending_edit_id || pending.draftId !== input.draft_id
        || pending.draftId !== (session.taskDraft?.draft_id ?? null) || pending.draftVersion !== (session.draftVersion ?? 0)
        || !pending.values.includes(input.value)) return { text: '这个选项已过期，请重新说明要修改的路线。', readonly: true };
      if (input.value === 'dismiss') {
        session.pendingRouteEdit = null;
        return { text: '已取消本次路线编辑。' };
      }
      const choice = input.value;
      input = structuredClone(pending.input);
      uiScopeArea = pending.uiScopeArea;
      if (choice === 'move' || choice === 'insert') {
        input.routeEditDecisions ??= {};
        const decision = input.routeEditDecisions[pending.index] ?? {};
        input.routeEditDecisions[pending.index] = choice === 'move' ? { ...decision, moveExisting: true }
          : { ...decision, include: [...(decision.include ?? []), pending.missing] };
      } else input.routeSelections = { ...input.routeSelections, [pending.key]: choice };
    }
    if (input?.intent === 'set_scope') return { text: '区域限定仅用于之后的点位名称解析。' };
    if (input?.cancel_change && !session.taskDraft) return { text: '当前没有待修改的任务。', readonly: true };
    if (input && ['create', 'submit_task', 'create_schedule', 'update_schedule'].includes(input.intent)
      && input.change_request && !session.taskDraft && !session.draftDeviceId && !Object.keys(session.draft ?? {}).length) {
      return neutral('change_request_no_draft', 'no_draft');
    }
    if (input?.intent === 'choose_location' && session.locationChoice?.kind === 'schedule') {
      const choice = session.locationChoice;
      const candidate = choice.candidates.find(item => item.point_id === input.pointId);
      if (!candidate || choice.id !== input.id || choice.draftVersion !== session.scheduleDraftVersion
        || !choice.candidateSchedule) return { text: '这组选项已失效，请重新核对定时规则。' };
      return proposeSchedule(session, { ...choice.candidateSchedule,
        params: withSelectedPoint(choice.candidateSchedule.params, choice.key, candidate) }, schedules);
    }
    if (input?.intent === 'replace_location' && session.pending?.kind === 'schedule') {
      const pending = session.pending;
      const location = pending.details.locations?.[input.index];
      const candidate = location?.alternatives.find(item => item.point_id === input.pointId);
      if (pending.id !== input.id || pending.state !== 'proposed' || pending.expiresAt <= Date.now()
        || !candidate || !location.key) return { text: '这张卡片或点位选项已失效，请重新核对规则。' };
      const old = pending.schedule;
      const draft = { deviceId: pending.deviceId, scheduleId: old.baseVersion ? old.scheduleId : undefined,
        baseVersion: old.baseVersion, recurrence: old.config.timing,
        uiScopeArea: old.uiScopeArea, params: withSelectedPoint(old.config.params, location.key, candidate) };
      if (old.config.params.routeState?.origin === 'edited') {
        const change = planRouteEdit(old.config.params, { route_edit: [
          { op: 'replace', from: location.point_id, to: [candidate.point_id] }
        ] }, catalog, pending.deviceId, { trace });
        if (change.error || change.unchanged) return { text: change.error?.text ?? change.text, readonly: true };
        draft.params = { ...old.config.params, ...change };
      }
      return proposeSchedule(session, draft, schedules, pending);
    }
    if (!input && stopPhrases.includes(text.trim().replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, ''))) {
      trace?.('intent_route', { intent: 'cancel', source: 'stop_exact' });
      return handle(session, { intent: 'cancel', target: 'ambiguous', requireChoice: true, offerDeviceCurrent: true }, tools, catalog, messageId, uiScopeArea);
    }
    if (input && session.taskDraft?.kind === 'schedule' && ['create', 'draft_slot'].includes(input.intent)) {
      if (input.intent === 'draft_slot' && input.value?.editor) return handle(session, input, tools, catalog, messageId, uiScopeArea);
      input = input.intent === 'draft_slot' ? { intent: 'create_schedule', mode: 'update', [input.slot]: input.value }
        : { ...input, intent: 'create_schedule', mode: 'update' };
    }
    if (input?.intent === 'review' && !session.taskDraft && !Object.keys(session.draft ?? {}).length && session.archivedDrafts?.length) {
      const restored = restoreLatestArchivedDraft(session);
      if (restored && session.taskDraft?.kind === 'schedule' && session.scheduleDraft) {
        return proposeSchedule(session, session.scheduleDraft, schedules);
      }
    }
    if (input && !['reinterpret', 'create_schedule', 'update_schedule'].includes(input.intent)) {
      trace?.('intent_route', { intent: input.intent, source: 'structured_action' });
      return complete(await (dispatchQuery(input, true) ?? handle(session, input, tools, catalog, messageId, uiScopeArea)));
    }
    const currentPointIds = session.taskDraft?.slots.route.value?.materialized_points ?? [];
    const draftPointLabels = currentPointIds.flatMap(id => {
      const point = catalog.points.find(item => (item.point_id ?? item.id) === id);
      return point ? [point.name, point.number, ...(point.aliases ?? [])].filter(Boolean) : [];
    });
    let semanticContext = null;
    const semanticPointCache = new Map();
    if (semanticMatcher && originalText && !['create_schedule', 'update_schedule'].includes(input?.intent)) {
      try {
        semanticContext = await semanticMatcher.matchTurn({
          text: originalText,
          catalog,
          deviceId: session.draftDeviceId ?? session.deviceId,
          uiScopeArea,
          signal
        });
        if (semanticContext) {
          trace?.('semantic_recall', {
            degraded: Boolean(semanticContext.degraded),
            degradeReason: semanticContext.degradeReason ?? null,
            latencyMs: semanticContext.latencyMs ?? 0,
            intents: (semanticContext.intents ?? []).slice(0, 5),
            points: (semanticContext.points ?? []).slice(0, 5).map(item => ({
              point_id: item.point_id ?? item.id,
              name: item.name,
              score: item.score,
              ...(item.match_by && { match_by: item.match_by })
            })),
            detections: (semanticContext.detections ?? []).slice(0, 4).map(item => ({
              code: item.code ?? item.id,
              label: item.label ?? item.name,
              score: item.score
            })),
            routeGroups: (semanticContext.routeGroups ?? []).slice(0, 3)
          });
        }
      } catch (error) {
        trace?.('semantic_recall', {
          degraded: true,
          degradeReason: error.code ?? error.name ?? 'semantic_error',
          intents: [],
          points: [],
          detections: []
        });
      }
    }
    const baseResolveLocation = tools.resolve_location
      ?? ((query, scope) => resolveLocation(query, catalog.points, scope));
    if (semanticContext || semanticMatcher) {
      tools = {
        ...tools,
        resolve_location: (query, scope = {}) => {
          const candidates = scope.semanticCandidates
            ?? semanticPointCache.get(query)
            ?? semanticContext?.points
            ?? [];
          return baseResolveLocation(query, { ...scope, semanticCandidates: candidates });
        }
      };
    }
    const preloadSemanticPoints = async parsedIntent => {
      if (!semanticMatcher?.matchPoints || !parsedIntent) return;
      const mentions = collectPointMentions(parsedIntent);
      await Promise.all(mentions.map(async mention => {
        if (semanticPointCache.has(mention)) return;
        try {
          const matched = await semanticMatcher.matchPoints(mention, catalog.points, { signal });
          const list = Array.isArray(matched) ? matched : (matched?.points ?? matched?.candidates ?? []);
          semanticPointCache.set(mention, list);
        } catch {
          semanticPointCache.set(mention, semanticContext?.points ?? []);
        }
      }));
    };
    const effectiveArchivedDrafts = Array.isArray(archivedDrafts)
      ? archivedDrafts
      : selectArchivedDraftsForContext(session, { text: originalText });
    const request = { session: { ...session, draft: migrateRoute(session.draft ?? {}) }, text: originalText, history, deviceContext, uiScopeArea, signal,
      forced_intent: input?.forced_intent, forced_mode: input?.forced_mode, draftPointLabels, semanticContext,
      chatSummary, taskMemories, recalledMemory: recalledChunks,
      ...(effectiveArchivedDrafts.length ? { archivedDrafts: effectiveArchivedDrafts } : {}),
      queryFocus: catalog.devices.find(device => device.id === queryFocus)?.name,
      trace,
      regions: [...new Set(catalog.points.flatMap(point => (
        Array.isArray(point.regions) && point.regions.length
          ? point.regions
          : [point.region ?? point.area]
      )).filter(Boolean))],
      async checkRoute(parsed) {
        const candidate = parsed.known_slots ?? parsed;
        let deviceId = session.draftDeviceId ?? session.deviceId;
        let draft = request.session.draft;
        const slotRoute = session.taskDraft?.slots.route.value;
        if (slotRoute?.materialized_points) draft = { ...draft, routeState: slotRoute };
        if (candidate.route_edit && parsed.intent === 'update_schedule' && candidate.scheduleId && schedules?.enabled) {
          try {
            const rule = await schedules.get(candidate.scheduleId);
            deviceId = rule.device_id;
            const active = session.scheduleDraft;
            draft = migrateRoute(active?.scheduleId === rule.id && active.baseVersion === rule.version ? active.params : rule.config.params ?? {});
          } catch {
            return;
          }
        }
        await preloadSemanticPoints(parsed);
        const error = candidate.route ? expandRoute(candidate.route, catalog, deviceId,
          { scopeArea: uiScopeArea, resolve: tools.resolve_location, warn: false }).error
          : candidate.route_edit && planRouteEdit(draft, candidate, catalog, deviceId, { uiScopeArea }).error;
        if (['ROUTE_SELF_CONTRADICTION', 'ROUTE_INCONSISTENT'].includes(error?.code)) {
          trace?.('route_edit_consistency', { valid: false, code: error.code });
          return error;
        }
      } };
    const thinkingMode = agentConfig?.thinking ?? 'summary';
    const loopEnabled = Boolean(loopPlanner || agentConfig);
    const loopStartedAt = Date.now();
    const collectedThinkingSteps = [];
    const identifiers = [
      ...(catalog?.devices ?? []).map(d => d.id),
      ...(session?.tasks ?? []).map(t => t.id)
    ].filter(Boolean);
    const emitFastStep = (kind, title, detail) => {
      if (!loopEnabled || thinkingMode === 'off') return;
      const step = {
        id: `step-${collectedThinkingSteps.length + 1}`,
        kind,
        title: sanitizeThinkingText(title, identifiers),
        detail: sanitizeThinkingText(detail ?? '', identifiers),
        elapsedMs: Date.now() - loopStartedAt
      };
      collectedThinkingSteps.push(step);
      onThinkingStep?.(step);
    };
    const attachThinking = out => (collectedThinkingSteps.length > 0 && thinkingMode !== 'off' && !out.thinkingSteps
      ? { ...out, thinkingSteps: collectedThinkingSteps }
      : out);

    // Unified Agent Loop: all free-text turns enter runAgentLoop when loopPlanner is configured.
    // Structured UI actions and stop phrases already short-circuited deterministically above.
    const memoryBundle = {
      chatSummary,
      taskMemories,
      recalledChunks,
      ...(effectiveArchivedDrafts.length ? { archivedDrafts: effectiveArchivedDrafts } : {})
    };
    const isFreeTextTurn = !['create_schedule', 'update_schedule'].includes(input?.intent);
    const canUseUnifiedLoop = Boolean(
      loopPlanner
      && registry
      && isFreeTextTurn
      && loopPlanner.isConfigured?.() !== false
    );

    let parsedFromLoop = null;
    if (canUseUnifiedLoop) {
      const synthesizeReply = streamingChat?.isConfigured?.()
        ? async ({ text: qText, observations, fallbackTemplate, signal: loopSignal, onThinkingDelta: emitTD, onAnswerDelta: emitAD }) => {
          const obsSummary = observations.map(o => `- ${o.name}: ${o.summary} (${JSON.stringify(o.data ?? {})})`).join('\n');
          const res = await streamingChat({
            systemPrompt: '你是巡检对话智能体。请严格依据下方只读工具观察结果用简洁中文正面回答用户所有问题，严禁编造任何未在工具结果中出现的数值、设备状态、任务编号或软硬件能力；若用户问及现有数据中未登记的功能或能力清单完整性，请如实说明平台暂无完整能力清单、该能力及完整性尚未确认，需以设备侧实际能力为准。',
            text: `用户问题：${qText}\n\n工具观察结果：\n${obsSummary}\n\n参考模板：${fallbackTemplate}`,
            signal: loopSignal,
            onThinkingDelta: emitTD,
            onAnswerDelta: emitAD
          });
          return { text: res.content, streamed: Boolean(res.content) };
        }
        : undefined;

      try {
        const loopRes = await runAgentLoop({
          text: originalText,
          session,
          semantic: semanticContext,
          memory: memoryBundle,
          registry,
          config: agentConfig ?? {},
          signal,
          onThinkingStep,
          onThinkingDelta,
          onAnswerDelta,
          trace,
          input,
          catalog,
          tools: { ...tools, memoryStore },
          recall,
          semanticMatcher,
          streamReply: synthesizeReply,
          stepModel: async ({ step, maxSteps, observations, availableTools, signal: stepSignal, onThinkingDelta: emitTD }) => {
            const planned = await loopPlanner({
              text: originalText,
              session: request.session,
              history,
              catalog,
              regions: request.regions,
              uiScopeArea,
              deviceContext,
              queryFocus: request.queryFocus,
              draftPointLabels,
              forced_intent: input?.forced_intent,
              forced_mode: input?.forced_mode,
              checkRoute: request.checkRoute,
              semanticContext,
              memoryContext: memoryBundle,
              observations,
              availableTools,
              toolsDescription: JSON.stringify(availableTools),
              step,
              maxSteps,
              thinkingMode,
              trace,
              signal: stepSignal,
              onThinkingDelta: emitTD
            });
            if (!planned) return null;
            if (planned.action === 'error' || planned.error) {
              return {
                error: planned.error,
                code: planned.code,
                thought: planned.thought,
                reasoning_content: planned.reasoningContent
              };
            }
            return {
              thought: planned.thought,
              reasoning_content: planned.reasoningContent,
              reasoningStreamed: Boolean(thinkingMode === 'full' && planned.reasoningContent),
              ...(planned.model && { model: planned.model }),
              ...(planned.tool_calls && { tool_calls: planned.tool_calls }),
              ...(planned.action === 'finalize' && { text: planned.answer, reply: planned.answer, streamable: !planned.answer }),
              ...(planned.action === 'intent' && {
                parsedIntent: planned.parsed,
                ...(planned.reply !== undefined && { reply: planned.reply }),
                ...(planned.fallback_reason && { fallback_reason: planned.fallback_reason })
              })
            };
          }
        });
        if (signal?.aborted) throw signal.reason ?? new Error('Request cancelled');
        const loopSteps = loopRes.thinkingSteps ?? [];
        if (loopRes.result?.error) {
          const response = neutral('model_call_failed');
          return { ...response, text: loopRes.result.error, requestFailed: true };
        }
        if (loopRes.result?.parsedIntent) {
          for (const s of loopSteps) collectedThinkingSteps.push(s);
          // Hand off to deterministic draft / confirmation / query pipeline below.
          parsedFromLoop = {
            input: loopRes.result.parsedIntent,
            ...(loopRes.result.model && { model: loopRes.result.model }),
            reply: loopRes.result.reply ?? '',
            ...(loopRes.result.fallback_reason && { fallback_reason: loopRes.result.fallback_reason })
          };
        } else if (loopRes.result?.text || loopRes.result?.reply) {
          const finalText = loopRes.result.text ?? loopRes.result.reply;
          return {
            text: finalText,
            readonly: true,
            streamed: Boolean(loopRes.streamed),
            ...(loopRes.factFallback && { factFallback: true }),
            ...(loopSteps.length && { thinkingSteps: loopSteps })
          };
        }
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        if (error?.name === 'ModelError') {
          const response = neutral('model_call_failed');
          return { ...response, text: error.message, requestFailed: true };
        }
        trace?.('agent_loop_fallback', { reason: error.code ?? error.name ?? 'loop_error' });
      }
    }

    let parsed = parsedFromLoop
      ?? (['create_schedule', 'update_schedule'].includes(input?.intent)
        ? { input }
        : await interpret(request));
    if (loopEnabled && !parsedFromLoop && isFreeTextTurn) {
      if (semanticContext?.intents?.length || semanticContext?.points?.length || recalledChunks?.length) {
        const parts = [];
        if (semanticContext?.intents?.length) parts.push(`候选意图 ${semanticContext.intents.length} 项`);
        if (semanticContext?.points?.length) parts.push(`点位线索 ${semanticContext.points.length} 项`);
        if (recalledChunks?.length) parts.push(`历史记忆 ${recalledChunks.length} 条`);
        emitFastStep('recall', '语义与记忆召回', parts.join('，'));
      }
      if (parsed.reasoningContent && thinkingMode === 'full') {
        const clean = sanitizeThinkingText(parsed.reasoningContent, identifiers);
        if (clean) onThinkingDelta?.(clean);
      }
      const fastThought = parsed.thought || (typeof parsed.reasoningContent === 'string' ? parsed.reasoningContent.slice(0, 180) : '');
      if (fastThought) emitFastStep('plan', '分析请求与规划', fastThought);
      trace?.('agent_loop', {
        mode: 'fast',
        steps: 1,
        toolCalls: 0,
        toolNames: [],
        thinkingMode,
        stoppedReason: 'converged',
        factFallback: false
      });
    }
    if (parsed.input?.intent === 'recall') {
      const evidence = await recall?.(parsed.input);
      if (!evidence?.length) return { text: '没有找到明确的历史内容，请重新说明你指的是哪个点位或任务。' };
      parsed = await interpret({ ...request, evidence });
      if (parsed.input?.intent === 'recall') return { text: '历史内容仍无法确定，请重新说明你指的是哪个点位或任务。' };
    }
    if (signal?.aborted) throw signal.reason ?? new Error('Request cancelled');
    if (parsed.error) {
      const response = neutral('model_call_failed');
      return { ...response, text: parsed.error, requestFailed: true };
    }
    let { input: intent, model, reply } = parsed;
    await preloadSemanticPoints(intent);
    trace?.('intent_route', { intent: intent.intent, about: intent.about, source: 'model' });
    if (intent.intent === 'confirm_card') {
      const pending = session.pending;
      const now = Date.now();
      if (!pending || pending.state !== 'proposed') {
        return attachThinking({ text: '当前没有待确认的操作卡片，请说明需要执行的任务。', readonly: true, ...(model && { model }) });
      }
      if (!Number.isFinite(pending.expiresAt) || pending.expiresAt <= now) {
        return attachThinking({ text: '这张确认卡片已过期，请重新核对任务后再确认。', readonly: true, ...(model && { model }) });
      }
      if (intent.card_id && intent.card_id !== pending.id) {
        return attachThinking({ text: '当前确认卡片已更新，请核对最新卡片后再确认。', readonly: true, ...(model && { model }) });
      }
      return attachThinking({
        cardDecision: {
          cardId: pending.id,
          choice: intent.choice,
          draftId: pending.draftId ?? null,
          draftVersion: pending.draftVersion ?? 0
        },
        ...(model && { model })
      });
    }
    if (intent.intent === 'unknown') return attachThinking(neutral(parsed.fallback_reason ?? 'model_unknown'));
    if (intent.intent === 'chat') {
      if (/底层模型|模型版本|(?:我是|我使用).{0,35}模型|(?:underlying|model version)|\bI (?:am|use)\b.{0,40}\bmodel\b/iu.test(reply ?? '')) {
        trace?.('chat_self_description', { warning: '模型信息应从查询注册表读取' });
      }
      if (intent.digression === true && (session.taskDraft || session.scheduleDraft || Object.keys(session.draft ?? {}).length)) {
        const transition = recordOffTopicTurn(session, catalog);
        trace?.('working_state_digression', { state: transition.state, demoted: transition.demoted });
        return attachThinking({
          text: reply || '你好，请告诉我需要什么帮助。',
          kind: 'chat',
          readonly: false,
          ...(model && { model })
        });
      }
      if (session.taskDraft?.pending_change || session.taskDraft?.status === 'collecting') {
        if (session.taskDraft.pending_change) {
          return attachThinking({ ...draftPrompt(session, catalog), readonly: true });
        }
        const siteTimeZone = schedules?.siteTimeZone ?? 'Asia/Shanghai';
        if (session.taskDraft.kind === 'schedule' && session.taskDraft.missing?.includes('recurrence')) {
          const missingFields = session.scheduleMissingFields ?? [];
          const { applied } = applyFollowUpDefaults(session, catalog, { siteTimeZone, missingRecurrenceFields: missingFields });
          if (applied.length && session.scheduleDraft) {
            session.scheduleDraft = { ...session.scheduleDraft, params: { ...session.draft } };
            const proposed = await proposeSchedule(session, session.scheduleDraft, schedules);
            if (proposed.proposal) {
              session.taskDraft.status = 'awaiting_confirmation';
              session.taskDraft.missing = [];
              session.scheduleMissingFields = [];
              return attachThinking(proposed);
            }
            const nextMissing = proposed.missingFields ?? missingFields;
            session.scheduleMissingFields = nextMissing;
            const keys = nextMissing.map(f => `recurrence.${f}`);
            recordClarifyPrompt(session.taskDraft, keys);
            const hint = followUpHint(session.taskDraft, keys);
            session.scheduleQuestion = `${proposed.text}${hint}`;
            return attachThinking({ text: session.scheduleQuestion, clarification: session.scheduleQuestion, readonly: true });
          }
          if (missingFields.length) {
            const keys = missingFields.map(f => `recurrence.${f}`);
            recordClarifyPrompt(session.taskDraft, keys);
            const hint = followUpHint(session.taskDraft, keys);
            const baseQ = session.scheduleBaseQuestion ?? session.scheduleQuestion ?? '请说明重复执行时间和规则有效期。';
            const text = `${baseQ}${hint}`;
            session.scheduleQuestion = text;
            return attachThinking({ text, clarification: text, readonly: true });
          }
        } else if (session.taskDraft.missing?.length) {
          const { applied } = applyFollowUpDefaults(session, catalog, { siteTimeZone });
          if (applied.length && !session.taskDraft.missing.length) {
            if (session.taskDraft.kind === 'schedule' && session.scheduleDraft) {
              session.scheduleDraft = { ...session.scheduleDraft, params: { ...session.draft } };
              const proposed = await proposeSchedule(session, session.scheduleDraft, schedules);
              if (proposed.proposal) {
                session.taskDraft.status = 'awaiting_confirmation';
                session.taskDraft.missing = [];
                return attachThinking(proposed);
              }
              const nextMissing = proposed.missingFields ?? [];
              session.scheduleMissingFields = nextMissing;
              const keys = nextMissing.map(f => `recurrence.${f}`);
              recordClarifyPrompt(session.taskDraft, keys);
              const hint = followUpHint(session.taskDraft, keys);
              session.scheduleBaseQuestion = proposed.text;
              session.scheduleQuestion = `${proposed.text}${hint}`;
              session.taskDraft.status = 'collecting';
              session.taskDraft.missing = ['recurrence'];
              return attachThinking({ text: session.scheduleQuestion, clarification: session.scheduleQuestion });
            }
            const reviewed = await handle(session, { intent: 'review' }, tools, catalog, messageId, uiScopeArea);
            return attachThinking(reviewed);
          }
        }
        return attachThinking({ ...draftPrompt(session, catalog), readonly: true });
      }
      if (!reply && streamingChat?.isConfigured?.() && typeof onAnswerDelta === 'function') {
        const streamed = await streamingChat({
          systemPrompt: '你是巡检对话智能体助手，请用简洁友好的中文回复用户普通咨询或问候，不得声称已执行设备操作。',
          text: originalText,
          history,
          signal,
          onThinkingDelta: thinkingMode === 'full' ? chunk => {
            const clean = sanitizeThinkingText(chunk, identifiers);
            if (clean) onThinkingDelta?.(clean);
          } : undefined,
          onAnswerDelta
        });
        if (streamed.content) {
          return attachThinking({ text: streamed.content.trim().slice(0, 300), kind: 'chat', readonly: true, streamed: true, ...(model && { model }) });
        }
      }
      return attachThinking({ text: reply || '你好，请告诉我需要什么帮助。', kind: 'chat', readonly: true, ...(model && { model }) });
    }
    if (intent.intent === 'clarify') {
      if (intent.about === 'query') return attachThinking(queryClarification(trace, intent.reason));
      if (['task', 'schedule'].includes(intent.about)) {
        intent = { ...intent.known_slots, intent: intent.about === 'task' ? 'create' : 'create_schedule',
          mode: intent.mode ?? intent.known_slots?.mode,
          ...(changeSlots.includes(intent.slot) && session.taskDraft?.slots[intent.slot]?.state === 'filled'
            && !(slotFields[intent.slot] ?? [intent.slot]).some(field => Object.hasOwn(intent.known_slots ?? {}, field))
            && { mode: 'update', change_request: { slot: intent.slot } }) };
      } else return neutral('model_unknown');
    }
    if (intent.change_request && !session.taskDraft && !session.draftDeviceId && !Object.keys(session.draft ?? {}).length) {
      return neutral('change_request_no_draft', 'no_draft');
    }
    if (intent.cancel_change && !session.taskDraft) return { text: '当前没有待修改的任务。', readonly: true };
    const query = dispatchQuery(intent, false, model);
    if (query) {
      const result = await query;
      return attachThinking(complete(model ? { ...result, model } : result));
    }
    if (intent.intent === 'cancel') {
      // A model may resolve "当前" to a task without the user having selected it.
      // Only a number present in the user's turn or a structured selection removes that ambiguity.
      const explicit = intent.targetTaskId && text.includes(intent.targetTaskId);
      if (!explicit) intent = { ...intent, targetTaskId: undefined, requireChoice: true,
        offerDeviceCurrent: intent.target === 'current', target: intent.target === 'bound' ? 'bound' : 'ambiguous' };
    }
    if (['create_schedule', 'update_schedule'].includes(intent.intent)) {
      if (!schedules?.enabled) return { text: '当前设备连接尚未启用定时下发。' };
      if ((session.taskDraft || session.scheduleDraft) && !intent.mode) {
        const activeScheduleCollecting = intent.intent === 'create_schedule'
          && (session.taskDraft?.kind === 'schedule' || Boolean(session.scheduleDraft))
          && (session.taskDraft?.status === 'collecting' || Boolean(session.taskDraft?.pending_change));
        if (activeScheduleCollecting) {
          intent = { ...intent, mode: 'update' };
        } else {
          return neutral('draft_mode_missing', 'mode');
        }
      }
      const { intent: _, recurrence, device, target_device, mode, skill, scheduleId, route_edit, routeSelections,
        routeEditDecisions, routeEditBaseVersion, ...params } = intent;
      let draft = session.scheduleDraft?.scheduleId === scheduleId ? session.scheduleDraft ?? {} : {};
      let rule;
      if (intent.intent === 'update_schedule') {
        if (!scheduleId) return { text: '请提供要修改的定时规则编号，或在定时任务页选择规则。' };
        try {
          rule = await schedules.get(scheduleId);
          if (draft.baseVersion !== rule.version) {
            draft = { scheduleId, baseVersion: rule.version, params: rule.config.params, recurrence: rule.config.timing };
          }
        } catch (error) {
          if (error.status !== 404) throw error;
          return { text: error.message };
        }
      }
      const selectedReference = target_device?.ref === 'focus' ? (queryFocus ? { scope: 'one', device_ids: [queryFocus] } : null)
        : target_device?.name ? { scope: 'one', device_ids: [target_device.name] } : device;
      const selection = resolveDeviceScope(catalog, selectedReference, rule?.device_id ?? draft.deviceId ?? session.deviceId, true);
      if (selection.error) return { text: selection.error };
      const [{ id: deviceId }] = selection.devices;
      if (rule && rule.device_id !== deviceId) {
        const name = catalog.devices.find(item => item.id === rule.device_id)?.name ?? '原设备';
        return { text: `这条定时规则属于${name}。如需在其他设备巡检，请新建规则。` };
      }
      const originalSession = session;
      const switchingRule = rule && session.scheduleDraft?.scheduleId !== scheduleId;
      let routeUpdate;
      if (route_edit) {
        if (rule && routeEditBaseVersion != null && rule.version !== routeEditBaseVersion) {
          return { text: '这个选项已过期，定时规则已更新。', readonly: true };
        }
        const source = migrateRoute(draft.params ?? {});
        routeUpdate = planRouteEdit(source, { route_edit, routeSelections, routeEditDecisions }, catalog, deviceId, { uiScopeArea, trace });
        if (routeUpdate.error) return routeEditError(session, { ...intent, routeEditBaseVersion: rule?.version }, routeUpdate.error, uiScopeArea);
        if (routeUpdate.unchanged) {
          const clearChange = session.taskDraft?.pending_change?.slot === 'route';
          if (clearChange) delete session.taskDraft.pending_change;
          return { text: routeUpdate.text, readonly: !clearChange };
        }
        session = structuredClone(session);
      }
      const baseParams = switchingRule || rule && !session.taskDraft ? { ...draft.params } : {};
      if (params.route) {
        delete baseParams.routeState;
        delete baseParams.routeBindings;
      }
      const merged = mergeTaskDraft(session, { ...baseParams, ...params,
          ...routeUpdate,
          target_device: target_device ?? (rule ? { name: deviceId } : undefined), device, mode: switchingRule ? 'new' : mode, skill },
        catalog, { focus: queryFocus, messageId, uiScopeArea,
          validateRoute: (candidate, id) => prepareInspection(candidate, catalog, id, tools.resolve_location) });
      if (merged.reply) return complete(merged.reply);
      if (routeUpdate && merged.errors.length) return { text: merged.errors[0].text, errorCode: merged.errors[0].code, readonly: true };
      const siteTimeZone = schedules?.siteTimeZone ?? 'Asia/Shanghai';
      const recurrenceChanged = recurrence && JSON.stringify({ ...draft.recurrence, ...recurrence }) !== JSON.stringify(draft.recurrence);
      const stillCollectingSchedule = session.taskDraft?.kind === 'schedule'
        && (session.taskDraft.missing?.length > 0 || (session.scheduleMissingFields?.length ?? 0) > 0);
      if (!merged.changed && !recurrenceChanged && !stillCollectingSchedule) {
        if (session.taskDraft.pending_change) return complete(changePrompt(session, catalog));
        if (intent.cancel_change) return complete({ text: '已取消本次修改。原任务草稿已保留。' });
        if (!Object.keys(params).length) return neutral('empty_update');
        return complete({ text: '当前任务参数已经是这样，没有变化。' });
      }
      session.taskDraft.kind = 'schedule';
      session.taskDraft.slots.recurrence = { state: 'empty' };
      if (recurrenceChanged && !merged.changed) {
        invalidateDraftCard(session);
        session.taskDraft.version++;
        session.draftVersion = session.taskDraft.version;
      }
      if (recurrence?.startsOn) {
        resetClarifyPrompt(session.taskDraft, 'recurrence.startsOn');
        clearDefaultNotice(session, 'recurrence.startsOn');
      }
      if (Object.hasOwn(recurrence ?? {}, 'endsOn') && recurrence.endsOn !== undefined) {
        resetClarifyPrompt(session.taskDraft, 'recurrence.endsOn');
        clearDefaultNotice(session, 'recurrence.endsOn');
      }
      const nextRecurrence = {
        ...(mode === 'new' ? {} : draft.recurrence),
        ...recurrence
      };
      if (!nextRecurrence.timeZone) nextRecurrence.timeZone = siteTimeZone;
      session.scheduleDraft = { deviceId: session.draftDeviceId, scheduleId, baseVersion: draft.baseVersion,
        params: { ...session.draft }, recurrence: nextRecurrence, uiScopeArea };

      let scheduleErrors = merged.errors;
      if (scheduleErrors.length && (
        (scheduleErrors[0]?.code === 'DEFAULT_ROUTE_AMBIGUOUS' && (session.taskDraft.clarify_counts?.default_route ?? 0) >= MAX_CLARIFY_PROMPTS)
        || (scheduleErrors[0]?.code === 'POINT_REGION_AMBIGUOUS' && (session.taskDraft.clarify_counts?.point_region ?? 0) >= MAX_CLARIFY_PROMPTS)
      )) {
        const resolvedCode = scheduleErrors[0].code;
        const { applied } = applyFollowUpDefaults(session, catalog, { siteTimeZone });
        if (applied.length) {
          scheduleErrors = scheduleErrors.filter(err => err.code !== resolvedCode);
          session.scheduleDraft = { ...session.scheduleDraft, params: { ...session.draft } };
        }
      }
      if (!scheduleErrors.length && session.taskDraft.missing.length) {
        const { applied } = applyFollowUpDefaults(session, catalog, { siteTimeZone });
        if (applied.length) {
          session.scheduleDraft = { ...session.scheduleDraft, params: { ...session.draft } };
        }
      }
      if (scheduleErrors.length || session.taskDraft.missing.length) {
        const choice = merged.routeFailure?.routeError?.choice;
        if (choice?.candidates?.length) {
          session.locationChoice = { ...choice, kind: 'schedule', id: crypto.randomUUID(),
            draftVersion: session.scheduleDraftVersion,
            candidateSchedule: { ...session.scheduleDraft, params: merged.routeFailure.candidateDraft } };
        }
        const { candidateSchedule, ...visibleChoice } = session.locationChoice ?? {};
        const locationChoice = candidateSchedule ? visibleChoice : undefined;
        const prompt = scheduleErrors.length
          ? errorPrompt(session, scheduleErrors, catalog, { prefix: merged.prefix, locationChoice, scopeOptions: scheduleErrors[0]?.scopeOptions })
          : (() => {
            const p = draftPrompt(session, catalog);
            return { ...p, text: merged.prefix ? `${merged.prefix}\n${p.text}` : p.text };
          })();
        return attachThinking({ ...prompt, ...(locationChoice && { locationChoice }) });
      }
      let proposed = await proposeSchedule(session, session.scheduleDraft, schedules);
      if (!proposed.proposal && proposed.missingFields?.length) {
        const { applied } = applyFollowUpDefaults(session, catalog, {
          siteTimeZone,
          missingRecurrenceFields: proposed.missingFields
        });
        if (applied.length) {
          session.scheduleDraft = { ...session.scheduleDraft, params: { ...session.draft } };
          proposed = await proposeSchedule(session, session.scheduleDraft, schedules);
        }
      }
      if (routeUpdate) {
        if (!proposed.proposal) return { ...proposed, readonly: true };
        Object.assign(originalSession, session);
      }
      if (proposed.proposal) {
        session.taskDraft.status = 'awaiting_confirmation';
        session.taskDraft.missing = [];
        session.taskDraft.slots.recurrence = { state: 'filled', value: session.scheduleDraft.recurrence, source: 'explicit', filled_at: new Date().toISOString(), turn_id: messageId };
        session.scheduleMissingFields = [];
        resetClarifyPrompt(session.taskDraft, ['recurrence.startsOn', 'recurrence.endsOn']);
      } else {
        session.taskDraft.status = 'collecting';
        session.taskDraft.missing = ['recurrence'];
        const missingFields = proposed.missingFields ?? [];
        session.scheduleMissingFields = missingFields;
        session.scheduleBaseQuestion = proposed.text;
        const keys = missingFields.map(f => `recurrence.${f}`);
        if (keys.length) {
          recordClarifyPrompt(session.taskDraft, keys);
          const hint = followUpHint(session.taskDraft, keys);
          if (hint) proposed = { ...proposed, text: `${proposed.text}${hint}` };
        }
        session.scheduleQuestion = proposed.text;
      }
      const routeSummary = routeUpdate && proposed.proposal.details.locations?.map(point => point.name);
      const summary = routeSummary?.length ? `已更新路线（共 ${routeSummary.length} 个点位）：${routeSummary.join(' → ')}。` : '';
      const change = session.taskDraft.pending_change ? changePrompt(session, catalog) : null;
      return attachThinking(complete({ ...proposed, ...(change && { slotOptions: change.slotOptions }), text: merged.prefix + summary + proposed.text + (change ? ' ' + change.text : '') }));
    }
    if (intent.intent === 'create' && !intent.mode && session.taskDraft && session.taskDraft.kind !== 'schedule'
      && (session.taskDraft.status === 'collecting' || session.taskDraft.pending_change)
      && (session.clarification || session.taskDraft.pending_change)) {
      const targetSlotNames = session.taskDraft.pending_change
        ? [session.taskDraft.pending_change.slot]
        : (session.taskDraft.missing ?? []);
      const suppliesMissing = targetSlotNames.some(slot => (slotFields[slot] ?? [slot]).some(field => Object.hasOwn(intent, field)));
      const currentDevName = session.taskDraft.slots.target_device?.value?.name;
      const conflictsDevice = Boolean(intent.target_device?.name && currentDevName && intent.target_device.name !== currentDevName);
      if (suppliesMissing && !conflictsDevice) {
        intent = { ...intent, mode: 'update' };
      }
    }
    const result = complete(await handle(session, intent, tools, catalog, messageId, uiScopeArea));
    return attachThinking(model ? { ...result, model } : result);
  };
}

async function proposeSchedule(session, draft, schedules, previous = null) {
  if (!schedules?.enabled) return { text: '当前设备连接尚未启用定时下发。' };
  if (!previous) session.locationChoice = null;
  try {
    const schedule = await schedules.propose(draft);
    let version = previous ? previous.scheduleDraftVersion : session.scheduleDraftVersion;
    if (!previous || version === session.scheduleDraftVersion) {
      session.scheduleDraft = { ...draft, params: schedule.config.params };
      version = session.scheduleDraftVersion = (version ?? 0) + 1;
    }
    if (session.taskDraft?.kind === 'schedule') {
      const currentRoute = session.taskDraft.slots.route.value;
      const params = schedule.config.params;
      const route = params.routeState ?? { declared: params.route,
        materialized_points: schedule.config.routeSnapshot?.resolved_points ?? currentRoute?.materialized_points ?? [],
        origin: 'declared', version: (currentRoute?.version ?? 0) + 1 };
      session.taskDraft.slots.route = { ...session.taskDraft.slots.route, state: 'filled', value: route };
      if (currentRoute !== route) session.taskDraft.version++;
      session.draftVersion = session.taskDraft.version;
      session.taskDraft.missing = session.taskDraft.missing.filter(slot => slot !== 'route');
      session.taskDraft.status = 'awaiting_confirmation';
      session.draft = { ...session.draft, ...schedule.config.params };
    }
    const importantNotices = (schedule.details?.notices ?? [])
      .filter(item => ['POINT_CAPABILITY_SCOPED', 'GLOBAL_DETECTION_SCOPE', 'FIRE_ALWAYS_ON', 'DEFAULT_APPLIED'].includes(item.code))
      .map(item => item.text);
    const replyText = importantNotices.length
      ? `${importantNotices.join(' ')} 请核对并确认定时规则。`
      : '请核对并确认定时规则。';
    return { text: replyText, proposal: { kind: 'schedule', deviceId: draft.deviceId, schedule,
      details: schedule.details, scheduleDraftVersion: version, ...(previous && { groupId: previous.groupId ?? previous.id }) } };
  } catch (error) {
    if (![400, 409].includes(error.status)) throw error;
    if (!previous && error.routeError?.choice?.candidates.length) {
      const { timing, ...params } = error.candidateDraft;
      const choice = { ...error.routeError.choice, kind: 'schedule', id: crypto.randomUUID(), draftVersion: session.scheduleDraftVersion };
      session.locationChoice = { ...choice, candidateSchedule: { ...draft, params } };
      return { text: error.message + ' 本次修改未生效。', errorCode: error.routeError.code, locationChoice: choice };
    }
    if (!previous && error.incompleteDraft) {
      session.scheduleDraft = { ...draft, params: error.incompleteDraft };
      session.scheduleDraftVersion = (session.scheduleDraftVersion ?? 0) + 1;
    }
    return { text: error.message + (error.routeError ? ' 本次修改未生效。' : ''), errorCode: error.routeError?.code,
      scopeOptions: error.routeError?.scopeOptions, ...(Array.isArray(error.missingFields) && { missingFields: error.missingFields }) };
  }
}

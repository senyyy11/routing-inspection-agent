import { draftPrompt, changePrompt, changeSlots, mergeTaskDraft, invalidateDraftCard } from './task-draft.js';
import { stopPhrases } from './inspection-skill.js';
import { handle, withSelectedPoint, prepareInspection, planRouteEdit, routeEditError } from './workflow.js';
import { resolveDeviceScope } from './device-scope.js';
import { expandRoute, migrateRoute } from './route-selector.js';
import { legacyQuery, queryHelp, readQueries, validateQueries } from './readonly-query.js';

export function createAgent(defaultCatalog, interpret, schedules) {
  return async ({ session, text, history, tools, input, messageId, recall, deviceContext, uiScopeArea, trace,
    queryFocus, setQueryFocus, catalog = defaultCatalog, signal }) => {
    tools = { ...tools, queryFocus, trace };
    let originalText = input?.intent === 'reinterpret' ? input.originalText : text;
    let selectedFallback;
    const neutral = (reason = 'model_unknown', kind) => {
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
    };
    const complete = result => {
      if (result.fallbackReason) return neutral(result.fallbackReason, result.fallbackReason === 'draft_mode_missing' ? 'mode' : undefined);
      if (result.clarificationChoice) return neutral('draft_mode_missing', 'mode');
      return selectedFallback ? { ...result, readonly: false, selectedFallback } : result;
    };
    if (input?.intent === 'fallback_choice') {
      const fallback = session.fallback;
      const option = fallback?.options.find(option => option.action.value === input.value);
      if (!fallback || fallback.id !== input.fallback_id || fallback.draft_id !== input.draft_id
        || fallback.draft_id !== (session.taskDraft?.draft_id ?? null)
        || fallback.draft_version !== (session.taskDraft?.version ?? null) || fallback.selected || !option) {
        return { text: '这个选项已过期，请使用当前选项。', readonly: true };
      }
      selectedFallback = { id: fallback.id, label: option.label };
      fallback.selected = option.label;
      originalText = fallback.originalText;
      if (changeSlots.includes(input.value)) {
        input = { intent: 'create', mode: 'update', change_request: { slot: input.value } };
      } else if (input.value === 'update' && fallback.kind !== 'mode') {
        return { ...neutral(fallback.reason, 'slots'), selectedFallback };
      } else {
        input = { intent: 'reinterpret', originalText, forced_intent: input.value === 'query' ? 'query' : 'task',
          ...(input.value !== 'query' && { forced_mode: input.value === 'update' ? 'update' : 'new' }) };
      }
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
    if (input && !['reinterpret', 'create_schedule', 'update_schedule'].includes(input.intent)) {
      trace?.('intent_route', { intent: input.intent, source: 'structured_action' });
      return complete(await (dispatchQuery(input, true) ?? handle(session, input, tools, catalog, messageId, uiScopeArea)));
    }
    const request = { session: { ...session, draft: migrateRoute(session.draft ?? {}) }, text: originalText, history, deviceContext, uiScopeArea, signal,
      forced_intent: input?.forced_intent, forced_mode: input?.forced_mode,
      queryFocus: catalog.devices.find(device => device.id === queryFocus)?.name,
      trace, regions: [...new Set(catalog.points.map(point => point.area))],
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
        const error = candidate.route ? expandRoute(candidate.route, catalog, deviceId,
          { scopeArea: uiScopeArea, resolve: tools.resolve_location, warn: false }).error
          : candidate.route_edit && planRouteEdit(draft, candidate, catalog, deviceId, { uiScopeArea }).error;
        if (['ROUTE_SELF_CONTRADICTION', 'ROUTE_INCONSISTENT'].includes(error?.code)) {
          trace?.('route_edit_consistency', { valid: false, code: error.code });
          return error;
        }
      } };
    let parsed = ['create_schedule', 'update_schedule'].includes(input?.intent) ? { input } : await interpret(request);
    if (parsed.input?.intent === 'recall') {
      const evidence = await recall?.(parsed.input);
      if (!evidence?.length) return { text: '没有找到明确的历史内容，请重新说明你指的是哪个点位或任务。' };
      parsed = await interpret({ ...request, evidence });
      if (parsed.input?.intent === 'recall') return { text: '历史内容仍无法确定，请重新说明你指的是哪个点位或任务。' };
    }
    if (signal?.aborted) throw signal.reason ?? new Error('Request cancelled');
    if (parsed.error) {
      const response = neutral('model_call_failed');
      return { ...response, text: session.taskDraft?.pending_change ? response.text : parsed.error, requestFailed: true };
    }
    let { input: intent, model, reply } = parsed;
    trace?.('intent_route', { intent: intent.intent, about: intent.about, source: 'model' });
    if (intent.intent === 'unknown') return neutral(parsed.fallback_reason ?? 'model_unknown');
    if (intent.intent === 'chat') {
      if (/底层模型|模型版本|(?:我是|我使用).{0,35}模型|(?:underlying|model version)|\bI (?:am|use)\b.{0,40}\bmodel\b/iu.test(reply ?? '')) {
        trace?.('chat_self_description', { warning: '模型信息应从查询注册表读取' });
      }
      return session.taskDraft?.pending_change || session.taskDraft?.status === 'collecting' ? { ...draftPrompt(session, catalog), readonly: true }
        : { text: reply || '你好，请告诉我需要什么帮助。', kind: 'chat', readonly: true, ...(model && { model }) };
    }
    if (intent.intent === 'clarify') {
      if (intent.about === 'query') return queryClarification(trace, intent.reason);
      if (['task', 'schedule'].includes(intent.about)) {
        intent = { ...intent.known_slots, intent: intent.about === 'task' ? 'create' : 'create_schedule',
          mode: intent.mode ?? intent.known_slots?.mode,
          ...(changeSlots.includes(intent.slot) && session.taskDraft?.slots[intent.slot]?.state === 'filled'
            && !Object.hasOwn(intent.known_slots ?? {}, intent.slot)
            && !(intent.slot === 'route' && intent.known_slots?.route_edit)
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
      return complete(model ? { ...result, model } : result);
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
      if ((session.taskDraft || session.scheduleDraft) && !intent.mode) return neutral('draft_mode_missing', 'mode');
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
      const recurrenceChanged = recurrence && JSON.stringify({ ...draft.recurrence, ...recurrence }) !== JSON.stringify(draft.recurrence);
      if (!merged.changed && !recurrenceChanged) {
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
      const nextRecurrence = { ...(mode === 'new' ? {} : draft.recurrence), ...recurrence };
      session.scheduleDraft = { deviceId: session.draftDeviceId, scheduleId, baseVersion: draft.baseVersion,
        params: { ...session.draft }, recurrence: nextRecurrence, uiScopeArea };
      if (merged.errors.length || session.taskDraft.missing.length) {
        const choice = merged.routeFailure?.routeError?.choice;
        if (choice?.candidates?.length) {
          session.locationChoice = { ...choice, kind: 'schedule', id: crypto.randomUUID(),
            draftVersion: session.scheduleDraftVersion,
            candidateSchedule: { ...session.scheduleDraft, params: merged.routeFailure.candidateDraft } };
        }
        const prompt = draftPrompt(session, catalog);
        const { candidateSchedule, ...visibleChoice } = session.locationChoice ?? {};
        return { ...prompt, text: merged.prefix + merged.errors.map(item => item.text).join(' ') + prompt.text,
          ...(candidateSchedule && { locationChoice: visibleChoice }) };
      }
      const proposed = await proposeSchedule(session, session.scheduleDraft, schedules);
      if (routeUpdate) {
        if (!proposed.proposal) return { ...proposed, readonly: true };
        Object.assign(originalSession, session);
      }
      if (proposed.proposal) {
        session.taskDraft.status = 'awaiting_confirmation';
        session.taskDraft.slots.recurrence = { state: 'filled', value: nextRecurrence, source: 'explicit', filled_at: new Date().toISOString(), turn_id: messageId };
      } else {
        session.taskDraft.status = 'collecting';
        session.taskDraft.missing = ['recurrence'];
        session.scheduleQuestion = proposed.text;
      }
      const routeSummary = routeUpdate && proposed.proposal.details.locations?.map(point => point.name);
      const summary = routeSummary?.length ? `已更新路线（共 ${routeSummary.length} 个点位）：${routeSummary.join(' → ')}。` : '';
      const change = session.taskDraft.pending_change ? changePrompt(session, catalog) : null;
      return complete({ ...proposed, ...(change && { slotOptions: change.slotOptions }), text: merged.prefix + summary + proposed.text + (change ? ' ' + change.text : '') });
    }
    const result = complete(await handle(session, intent, tools, catalog, messageId, uiScopeArea));
    return model ? { ...result, model } : result;
  };
}

const queryQuestions = { ambiguous_task_ref: '请说明要查设备正在执行的任务，还是指定一条历史任务。',
  ambiguous_device: '请说明要查询哪台设备。', missing_query_subject: '请说明要查询哪个对象。', missing_query_attribute: '请说明想查看这个对象的哪项信息。' };

function queryClarification(trace, reason, text = queryQuestions[reason] ?? queryHelp) {
  trace?.('query_reference', { status: 'need_clarification', reason, candidates: [] });
  trace?.('query_reader', { readers: [], status: 'need_clarification' });
  trace?.('query_reply', { text, template_fallback: true, renderer: 'template' });
  return { text, readonly: true };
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
    return { text: '请核对并确认定时规则。', proposal: { kind: 'schedule', deviceId: draft.deviceId, schedule,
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
      scopeOptions: error.routeError?.scopeOptions };
  }
}

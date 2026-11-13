import { handle, withSelectedPoint } from './workflow.js';
import { resolveDeviceScope } from './device-scope.js';
import { migrateRoute } from './route-selector.js';
import { legacyQuery, queryHelp, readQueries, requiresQuery, validateQueries } from './readonly-query.js';

export function createAgent(defaultCatalog, interpret, schedules) {
  return async ({ session, text, history, tools, input, messageId, recall, deviceContext, uiScopeArea, trace,
    queryFocus, setQueryFocus, catalog = defaultCatalog }) => {
    const dispatchQuery = (intent, fromUi = false) => {
      const mapped = intent.intent === 'query' ? { queries: validateQueries(intent.queries, fromUi), legacy: fromUi ? intent.queryContext : undefined }
        : legacyQuery(intent);
      if (!mapped) return null;
      if (!mapped.queries) return queryClarification(trace, 'invalid_query');
      return readQueries(mapped.queries, { session, text, tools, catalog, scheduleService: schedules, zone: schedules?.siteTimeZone,
        uiScopeArea, trace, queryFocus, setQueryFocus }, mapped.legacy)
        .catch(error => {
          trace?.('query_error', { code: error.code ?? error.name });
          return queryClarification(trace, 'query_read_failed', '暂时无法读取所查询的信息，请稍后重试。');
        });
    };
    if (input?.intent === 'set_scope') return { text: '区域限定仅用于之后的点位名称解析。' };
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
      return proposeSchedule(session, draft, schedules, pending);
    }
    if (input) return dispatchQuery(input, true) ?? handle(session, input, tools, catalog, messageId, uiScopeArea);
    const request = { session: { ...session, draft: migrateRoute(session.draft ?? {}) }, text, history, deviceContext, uiScopeArea,
      queryFocus: catalog.devices.find(device => device.id === queryFocus)?.name,
      trace, regions: [...new Set(catalog.points.map(point => point.area))] };
    let parsed = await interpret(request);
    if (parsed.input?.intent === 'recall') {
      const evidence = await recall?.(parsed.input);
      if (!evidence?.length) return { text: '没有找到明确的历史内容，请重新说明你指的是哪个点位或任务。' };
      parsed = await interpret({ ...request, evidence });
      if (parsed.input?.intent === 'recall') return { text: '历史内容仍无法确定，请重新说明你指的是哪个点位或任务。' };
    }
    if (parsed.error) return parsed.code === 'MODEL_QUERY' || parsed.code === 'MODEL_QUERY_REFERENCE'
      ? queryClarification(trace, parsed.code) : { text: parsed.error };
    let { input: intent, model, reply } = parsed;
    const query = dispatchQuery(intent);
    if (query) {
      const result = await query;
      return model ? { ...result, model } : result;
    }
    if (intent.intent === 'unknown' && requiresQuery(text)) return queryClarification(trace, 'unstructured_system_question');
    if (intent.intent === 'clarify' && (intent.reason || requiresQuery(text) || /[？?]|查|多少|什么|怎样|是否/u.test(text))) {
      return queryClarification(trace, intent.reason ?? 'unstructured_query_clarification');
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
      const { intent: _, recurrence, device, scheduleId, ...params } = intent;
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
      const selection = resolveDeviceScope(catalog, device, rule?.device_id ?? draft.deviceId ?? session.deviceId, true);
      if (selection.error) return { text: selection.error };
      const [{ id: deviceId }] = selection.devices;
      if (rule && rule.device_id !== deviceId) {
        const name = catalog.devices.find(item => item.id === rule.device_id)?.name ?? '原设备';
        return { text: `这条定时规则属于${name}。如需在其他设备巡检，请新建规则。` };
      }
      const routeChange = params.route || params.points;
      const nextParams = { ...migrateRoute(draft.params ?? {}), ...migrateRoute(params) };
      if (Object.hasOwn(params, 'priority')) nextParams.priority_source = 'user';
      if (routeChange) {
        delete nextParams.routeBindings;
        nextParams.routeScopeArea = uiScopeArea;
      }
      return proposeSchedule(session, { deviceId, scheduleId, baseVersion: draft.baseVersion, uiScopeArea,
        params: nextParams, recurrence: { ...draft.recurrence, ...recurrence } }, schedules);
    }
    if (intent.intent === 'model_info') {
      const text = model?.reported
        ? `本轮模型服务返回的模型是 ${model.reported}。`
        : `本轮请求的模型是 ${model?.requested ?? '未知'}。服务未返回实际模型 ID。`;
      return { text, model };
    }
    const result = reply && intent.intent === 'unknown'
      ? { text: reply, kind: 'chat' }
      : await handle(session, intent, tools, catalog, messageId, uiScopeArea);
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

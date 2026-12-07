import { validateQueries } from '../agent/query/readonly-query.js';
import { problem } from './confirmation-guard.js';

export function turnInput(body) {
  if (body.action === undefined) {
    if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 1000) {
      throw problem(400, '请输入 1 至 1000 字。');
    }
    return { text: body.text };
  }
  const action = body.action;
  if (body.text !== undefined || !action || typeof action !== 'object' || Array.isArray(action)) {
    throw problem(400, '操作请求格式无效。');
  }
  switch (action.type) {
    case 'cancel_change':
    case 'fallback_choice': {
      const { draft_id, fallback_id, value } = action;
      const idValid = id => typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id);
      if (!(draft_id === null || idValid(draft_id))) break;
      if (action.type === 'fallback_choice' && (!idValid(fallback_id)
        || !['update', 'query', 'new', 'task', 'route', 'task_detections', 'execute_at', 'target_device', 'priority'].includes(value))) break;
      const fields = { type: action.type, draft_id,
        ...(action.type === 'fallback_choice' && { fallback_id, value }) };
      return { action: fields, input: { ...fields, intent: action.type },
        text: action.type === 'cancel_change' ? '不改了' : '选择下一步操作' };
    }
    case 'route_edit_choice': {
      const { draft_id, pending_edit_id, value } = action;
      const validId = id => typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id);
      if (!(draft_id === null || validId(draft_id)) || !validId(pending_edit_id)
        || !(validId(value) || typeof value === 'string' && /^[\w-]{1,100}$/.test(value))) break;
      const fields = { type: action.type, draft_id, pending_edit_id, value };
      return { action: fields, input: { ...fields, intent: action.type }, text: '选择路线编辑选项' };
    }
    case 'device_status':
      return { action: { type: action.type }, text: '查看设备状态', input: { intent: 'device_status' } };
    case 'default_route':
    case 'draft_slot': {
      const { draft_id, target_device, slot, value, route_id, route_name } = action;
      if (!(draft_id === null || typeof draft_id === 'string' && /^[a-f0-9-]{36}$/i.test(draft_id))
        || !(target_device === null || typeof target_device === 'string' && target_device.length > 0 && target_device.length <= 100)) break;
      if (action.type === 'draft_slot' && (!draft_id || !['target_device', 'skill', 'route', 'task_detections', 'execute_at', 'priority'].includes(slot)
        || value === undefined || JSON.stringify(value).length > 10000)) break;
      if (action.type === 'default_route'
        && ((route_id !== undefined && (typeof route_id !== 'string' || !route_id.trim() || route_id.length > 100))
          || (route_name !== undefined && (typeof route_name !== 'string' || !route_name.trim() || route_name.length > 100)))) break;
      const routeId = typeof route_id === 'string' ? route_id.trim() : undefined;
      const routeName = typeof route_name === 'string' ? route_name.trim() : undefined;
      const fields = {
        type: action.type,
        draft_id,
        target_device,
        ...(action.type === 'draft_slot' && { slot, value }),
        ...(action.type === 'default_route' && routeId && { route_id: routeId }),
        ...(action.type === 'default_route' && routeName && { route_name: routeName })
      };
      return { action: fields, text: action.type === 'default_route' ? (routeName ? `使用${routeName}` : '使用默认巡检路线') : '补充任务草稿',
        input: action.type === 'default_route'
          ? { intent: 'create', route: { selectors: [{ mode: 'default_route', ...(routeId && { route_id: routeId }), ...(routeName && { route_name: routeName }) }] }, timing: 'immediate',
            ...(target_device && { target_device: { id: target_device } }) }
          : { intent: 'draft_slot', draft_id, target_device, slot, value } };
    }
    case 'choose_interpretation': {
      const { id, forced_intent, forced_mode } = action;
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)
        || !(forced_mode === undefined && ['query', 'submit_task'].includes(forced_intent)
          || forced_intent === undefined && ['new', 'update'].includes(forced_mode))) break;
      return { action: { type: action.type, id, ...(forced_intent ? { forced_intent } : { forced_mode }) },
        text: forced_intent ? (forced_intent === 'query' ? '查询信息' : '下发任务') : (forced_mode === 'new' ? '新建任务' : '修改当前草稿') };
    }
    case 'review_draft':
      return { action: { type: action.type }, text: '核对当前草稿', input: { intent: 'review' } };
    case 'query_selection': {
      const { subject, id, attributes, deviceScope, current, limit } = action;
      if (!['task', 'draft', 'schedule'].includes(subject)
        || typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)
        || (current !== undefined && (current !== true || subject !== 'task'))
        || (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 50))) break;
      const queries = validateQueries([{ subject, ref: { kind: 'id', value: id }, attributes,
        ...(deviceScope && { device_scope: deviceScope }) }], true);
      if (!queries) break;
      const fields = { type: action.type, subject, id, attributes, ...(deviceScope && { deviceScope }), ...(current && { current }), ...(limit && { limit }) };
      return { action: fields, text: '查询所选对象', input: { intent: 'query', queries,
        queryContext: { currentChoice: current, limit } } };
    }
    case 'choose_location':
    case 'replace_location': {
      const { id, pointId, index } = action;
      const replacing = action.type === 'replace_location';
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || typeof pointId !== 'string' || !pointId.trim()
        || pointId.length > 100 || (replacing && (!Number.isSafeInteger(index) || index < 0))) break;
      const fields = { id, pointId, ...(replacing && { index }) };
      return { action: { type: action.type, ...fields }, text: replacing ? '更换巡检点位' : '选择巡检点位',
        input: { intent: action.type, ...fields } };
    }
    case 'select_area':
      if (typeof action.area === 'string' && action.area.trim() && action.area.length <= 100) {
        return { action: { type: action.type, area: action.area },
          text: '选择区域：' + action.area, input: { intent: 'set_scope' } };
      }
      break;
    case 'cancel_request':
    case 'task_result': {
      const intent = action.type === 'cancel_request' ? 'cancel' : action.intent;
      const labels = { cancel: '申请取消任务', status: '查询任务进度', alarms: '查询任务告警', images: '查看巡检图片' };
      const validId = typeof action.taskId === 'string' && /^[a-f0-9-]{36}$/.test(action.taskId);
      if ((action.type === 'cancel_request' ? action.taskId === undefined || validId : validId && ['status', 'alarms', 'images'].includes(intent))
        && (action.limit === undefined || (intent === 'images' && Number.isSafeInteger(action.limit) && action.limit >= 1 && action.limit <= 50))) {
        const { taskId, limit } = action;
        return { action: { type: action.type, intent, ...(taskId && { taskId }), ...(limit && { limit }) }, text: labels[intent],
          input: { intent, target: 'bound', selectedTaskId: taskId, limit } };
      }
      break;
    }
    case 'cancel_device_current': {
      const { deviceId } = action;
      if (deviceId !== undefined && (typeof deviceId !== 'string' || !deviceId.trim() || deviceId.length > 100)) break;
      return { action: { type: action.type, ...(deviceId && { deviceId }) }, text: '核对并取消设备正在运行的任务',
        input: { intent: 'cancel', target: 'current', ...(deviceId && { device: { scope: 'one', device_ids: [deviceId] } }) } };
    }
    case 'abandon_operation':
      if (typeof action.id === 'string' && /^[a-f0-9-]{36}$/.test(action.id)) {
        return { action: { type: action.type, id: action.id }, text: '放弃本次下发' };
      }
      break;
    case 'confirm': {
      const labels = { submit: '确认下发', interrupt: '确认打断并下发', refresh: '重新检查设备状态',
        cancel: '确认取消任务', dismiss: '取消本次下发', edit: '修改参数', activate_schedule: '确认定时规则' };
      if (typeof action.id === 'string' && /^[a-f0-9-]{36}$/.test(action.id)
        && typeof action.choice === 'string' && Object.hasOwn(labels, action.choice)
        && (action.draft_id === null || typeof action.draft_id === 'string' && /^[a-f0-9-]{36}$/i.test(action.draft_id))
        && Number.isSafeInteger(action.draft_version) && action.draft_version >= 0) {
        return { action: { type: action.type, id: action.id, choice: action.choice,
          draft_id: action.draft_id, draft_version: action.draft_version }, text: labels[action.choice] };
      }
      throw problem(409, '任务内容已更新，请重新确认。');
    }
  }
  throw problem(400, '不支持的操作。');
}

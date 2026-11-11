export const priorities = ['low', 'normal', 'high'];
export const stateLabels = { idle: '空闲', busy: '任务中', returning: '返航中', charging: '充电中' };
export const taskLabels = { queued: '已排队', accepted: '已接收', running: '执行中', completed: '已完成', canceled: '已取消', failed: '执行失败' };
const say = text => ({ text });
const clarify = text => ({ text, clarification: text });

export function commandKey(command, timing) {
  const { startAt, ...fields } = command;
  return JSON.stringify({ ...fields, startAt: timing === 'scheduled' ? startAt : null });
}

export function prepare(draft, catalog) {
  if (draft.recurrence) return say('当前只能下发单次预约。请指定哪一天执行，或保留草稿等待重复计划功能。');
  const selected = draft.route === 'default'
    ? catalog.defaultRoute.map(point => ({ point }))
    : draft.points;
  const points = [];
  const unsupported = [];
  if (!selected?.length) return clarify('请选择默认路线，或按顺序指定巡检点位。');
  for (const item of selected) {
    const matches = catalog.points.filter(point => [point.id, point.name, ...point.aliases].includes(item.point)
      && (!draft.area || point.area === draft.area));
    if (matches.length !== 1) return clarify(`请明确点位「${item.point}」，或调整所选区域。`);
    const point = matches[0];
    const detection = item.detection ?? draft.detection;
    if ((detection && detection !== point.detection) || (draft.detection && draft.detection !== point.detection)) {
      unsupported.push(`${point.name}（仅支持${catalog.detections[point.detection]}）`);
    }
    points.push({ pointId: point.id, lat: point.lat, lng: point.lng, detection: point.detection });
  }
  if (unsupported.length) return clarify(`${unsupported.join('、')}暂不支持指定的检测项，请修改点位或检测要求。`);
  if (!draft.timing) return clarify('请告诉我现在执行，还是指定开始时间。');
  if (draft.timing === 'scheduled' && !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(draft.startAt ?? '')) {
    return clarify('请指定带时区的计划开始时间。');
  }
  const start = draft.timing === 'immediate' ? new Date() : new Date(draft.startAt);
  if (!Number.isFinite(start.getTime()) || (draft.timing === 'scheduled' && start <= new Date())) {
    return clarify('请指定未来的开始时间。');
  }
  return { points, startAt: start.toISOString(), count: draft.count ?? 1, priority: draft.priority ?? 'normal' };
}

export async function handle(session, input, tools, catalog, messageId) {
  const resultIntents = ['status', 'alarms', 'images'];
  const boundDevice = catalog.devices.find(device => device.id === session.deviceId);
  if (input.intent === 'hold') {
    session.pending = null;
    session.clarification = null;
    return say('本轮未发起设备操作。已有草稿可以继续修改。');
  }
  if (input.intent === 'clarify') {
    session.pending = null;
    return { ...clarify(input.question || '请说明要查询还是发起巡检，以及具体对象。'), kind: 'chat' };
  }
  if (session.phase === 'completed' && !resultIntents.includes(input.intent)) {
    return say('当前任务已完成，本会话只支持查询本任务结果。请新建会话发起巡检任务。');
  }
  if (input.device && ![session.deviceId, boundDevice?.name].includes(input.device)) {
    session.pending = null;
    return clarify(`当前会话属于${boundDevice?.name ?? session.deviceId}，请核对「${input.device}」并切换到对应设备会话。`);
  }
  if (input.intent === 'device_status') {
    const status = await tools.deviceStatus();
    return say(`设备状态：${stateLabels[status.state] ?? '未知'}。`);
  }
  if (input.intent === 'current_task') {
    const status = await tools.deviceStatus();
    if (status.state !== 'busy') {
      session.observedTaskId = null;
      if (status.state === 'idle') return say('设备当前空闲，没有正在执行的任务。');
      return say(`设备当前状态：${stateLabels[status.state] ?? '未知'}，未取得正在执行的任务信息。`);
    }
    session.observedTaskId = typeof status.taskId === 'string' ? status.taskId : null;
    const priority = { low: '低', normal: '普通', high: '高' }[status.priority];
    const details = [
      typeof status.taskName === 'string' && status.taskName.trim(),
      status.taskId && `任务编号 ${status.taskId}`,
      priority && `优先级 ${priority}`
    ].filter(Boolean).join('，');
    return say(details ? `设备当前正在执行：${details}。` : '设备正在执行任务，但本次回执未提供任务详情。');
  }
  if (resultIntents.includes(input.intent)) {
    if (!session.taskId) return say(session.phase === 'dispatch_unknown'
      ? '上次下发回执待核实，暂无法按任务编号查询，请先核对设备记录。'
      : '当前会话还没有已绑定的任务。');
    const result = await tools.taskResult(input.intent, input.limit);
    if (input.intent === 'images') {
      const images = result.images ?? [];
      const count = input.limit ?? 1;
      const text = images.length === 0 ? '当前暂无可用图片。'
        : result.total < count ? `当前共拍摄 ${result.total} 张，已返回全部可用图片。`
        : input.limit ? `已返回 ${images.length} 张图片。` : '已返回最近一张图片。';
      return { text, images };
    }
    if (input.intent === 'alarms') {
      return say(Array.isArray(result.alarms)
        ? result.alarms.length ? result.alarms.join('；') : '设备返回本任务暂无告警。'
        : '设备未提供可查询的告警数据。');
    }
    const detail = Array.isArray(result.results) ? result.results.join('；') : '';
    return say(`任务${taskLabels[result.status] ?? '状态未知'}。${detail}`);
  }

  if (input.intent === 'cancel') {
    session.pending = null;
    const currentTaskId = session.observedTaskId;
    const explicit = input.targetTaskId;
    if (explicit && explicit !== session.taskId && explicit !== currentTaskId) {
      return clarify('请先查询设备当前运行的任务，再明确要取消的任务编号。');
    }
    if (!explicit && input.target !== 'bound' && input.target !== 'current'
      && currentTaskId && session.taskId && currentTaskId !== session.taskId) {
      return clarify(`要取消设备正在执行的任务 ${currentTaskId}，还是本会话的任务 ${session.taskId}？`);
    }
    const current = explicit ? explicit !== session.taskId : input.target === 'current'
      || (input.target !== 'bound' && !session.taskId && Boolean(currentTaskId));
    const taskId = current ? currentTaskId : session.taskId;
    if (!taskId) return clarify('请先查询设备当前任务，或打开要取消的任务会话。');
    if (!current && ['canceled', 'failed'].includes(session.phase)) return say('本会话任务已结束。');
    return { text: '请核对要取消的任务。',
      proposal: { kind: 'cancel', taskId, current, details: { device: boundDevice?.name ?? session.deviceId } } };
  }
  if (!['create', 'review'].includes(input.intent)) return say('可以说明巡检点位、路线和执行时间，或查询当前任务。');
  if (session.taskId) return say('本会话已有任务，请新建会话发起另一条任务。');
  if (session.phase === 'dispatch_unknown') return say('上一条下发未取得明确回执，请先核实设备记录。');

  session.pending = null;
  if (input.intent === 'create') {
    const { intent, device, ...fields } = input;
    const problem = updateDraft(session, fields, catalog, messageId);
    if (problem) return problem;
  }
  const next = session.draft;
  const command = prepare(next, catalog);
  if (command.text) return command;

  const points = command.points.map(item => {
    const point = catalog.points.find(entry => entry.id === item.pointId);
    return { name: point.name, skill: catalog.detections[item.detection] };
  });
  const details = {
    device: boundDevice?.name ?? session.deviceId, points,
    time: next.timing === 'immediate' ? '立即执行' : next.startAt,
    count: command.count, priority: { low: '低', normal: '普通', high: '高' }[command.priority]
  };
  return { text: '请核对巡检任务。',
    proposal: { kind: 'submit', details, commandKey: commandKey(command, next.timing) } };
}

function updateDraft(session, fields, catalog, messageId) {
  if (!Object.keys(fields).length) return clarify('请说明本轮要新增或修改的巡检参数。');
  if (fields.area && !catalog.points.some(point => point.area === fields.area)) {
    return clarify(`区域「${fields.area}」不在配置中，请重新选择。`);
  }
  if (fields.route === 'default' && fields.points?.length) return clarify('请选择默认路线，或明确指定点位顺序。');
  const next = { ...session.draft };
  if (fields.route === 'default') {
    delete next.points;
    if (!fields.area) delete next.area;
  }
  if (fields.route === 'custom' && next.route === 'default') delete next.points;
  if (fields.area !== undefined && fields.area !== next.area) {
    delete next.points;
    delete next.route;
  }
  if (fields.timing === 'immediate') delete next.startAt;
  Object.assign(next, fields);
  if (fields.points) next.route = 'custom';
  session.draft = next;
  session.draftVersion = (session.draftVersion ?? 0) + 1;
  const sources = session.draftSources ?? {};
  session.draftSources = Object.fromEntries(Object.keys(next).flatMap(field => {
    const source = Object.hasOwn(fields, field) ? messageId : sources[field];
    return source ? [[field, source]] : [];
  }));
}

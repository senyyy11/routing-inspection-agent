export const stateLabels = { idle: '空闲', busy: '任务中', returning: '返航中', charging: '充电中' };
export const taskLabels = { queued: '已排队', accepted: '已接收', running: '执行中', paused: '已暂停',
  completed: '已完成', canceled: '已取消', failed: '执行失败', dispatch_unknown: '下发回执待核实',
  rejected: '设备拒绝', not_sent: '未发送', active: '已下发' };
export const scheduleStateLabels = { active: '已启用', updating: '待生效', paused: '已暂停', expired: '已过期', deleted: '已删除' };
export const scheduleRunLabels = {
  ...scheduleStateLabels, ...taskLabels,
  pending_dispatch: '待下发', dispatching: '下发中', dispatched: '设备已接收',
  skipped: '已跳过', cancelled: '已取消', cancel_pending: '取消待确认',
  unknown: '状态未知', superseded: '已被修改替代', missed: '已错过'
};
export const cancelReceiptLabels = {
  canceled: '已取消', accepted: '设备已接收取消请求',
  rejected: '设备拒绝取消', running: '设备报告任务仍在运行', queued: '设备报告任务仍在排队'
};
export const normalizeTaskStatus = status => status === 'cancelled' ? 'canceled' : status;
export const taskStateLabel = status => {
  const normalized = normalizeTaskStatus(status);
  return Object.hasOwn(taskLabels, normalized) ? taskLabels[normalized] : '状态未记录';
};
export const terminalTask = status => ['completed', 'canceled', 'failed', 'rejected', 'not_sent'].includes(normalizeTaskStatus(status));

export const stateLabels = { idle: '空闲', busy: '任务中', returning: '返航中', charging: '充电中' };
export const taskLabels = { queued: '已排队', accepted: '已接收', running: '执行中', paused: '已暂停',
  completed: '已完成', canceled: '已取消', failed: '执行失败', dispatch_unknown: '下发回执待核实',
  rejected: '设备拒绝', not_sent: '未发送', active: '已下发' };
export const terminalTask = status => ['completed', 'canceled', 'cancelled', 'failed', 'rejected', 'not_sent'].includes(status);

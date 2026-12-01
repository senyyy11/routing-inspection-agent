import { priorities } from '../agent/inspection-skill.js';
import { stateLabels } from '../agent/task-state.js';
import { adaptDeviceSnapshot, triValue } from '../agent/query/device-snapshot.js';

const isDeviceError = error => error?.name === 'DeviceError';

export async function readDeviceSnapshot(tools) {
  try {
    const status = adaptDeviceSnapshot(undefined, await tools.deviceStatus());
    const state = triValue(status.state);
    const task = triValue(status.current_task);
    if (state === 'busy') return { state, taskId: task?.device_task_id, priority: triValue(task?.priority) };
    if (state) return { state };
  } catch (error) {
    if (!isDeviceError(error)) throw error;
  }
  return { state: 'unavailable' };
}

export function dispatchPolicy(snapshot, timing, priority) {
  const direct = (label, hint) => ({ hint, options: [{ choice: 'submit', label, primary: true }] });
  const stop = label => ({ choice: 'interrupt', label, danger: true });
  if (snapshot.state === 'unavailable') {
    return { hint: '无法获取设备状态。移动巡检需要先确认设备状态，请重新查询。', options: [] };
  }
  if (timing === 'scheduled') {
    return direct('确认下发', `设备当前${stateLabels[snapshot.state]}，预约执行由设备安排。`);
  }
  switch (snapshot.state) {
    case 'idle': return direct('确认执行', '设备空闲。');
    case 'returning': return direct('确认下发', '设备正在返航充电，预计充电完成后执行。');
    case 'charging': return direct('确认下发', '设备正在充电，预计充电完成后执行。');
    case 'busy': {
      if (!snapshot.taskId || !priorities.includes(snapshot.priority)) {
        const { options } = direct('不打断，直接下发');
        return { hint: '当前任务优先级未知。' + (snapshot.taskId ? '选择打断时，当前任务将被终止。' : '设备未提供当前任务标识，无法打断。'),
          options: [...options, ...(snapshot.taskId ? [stop('打断并执行')] : [])] };
      }
      const comparison = priorities.indexOf(snapshot.priority) - priorities.indexOf(priority);
      if (comparison < 0) {
        return { ...direct('继续下发', '新任务优先级较高，设备可能会中断当前任务。当前任务优先级来自设备回报。'), mayPreempt: true };
      }
      const hint = comparison > 0
        ? '当前任务优先级更高（设备回报）。选择打断时，当前任务将被终止。'
        : '设备正在执行同优先级任务（设备回报），新任务预计延后。选择打断时，当前任务将被终止。';
      const label = comparison > 0 ? '不打断，直接下发' : '同意延后';
      return { hint, options: [{ choice: 'submit', label, primary: true },
        stop(comparison > 0 ? '打断并执行' : '先执行新任务（打断）')] };
    }
  }
}

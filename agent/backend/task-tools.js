import { DeviceError } from './device.js';

const taskStatuses = new Set(['queued', 'accepted', 'running', 'completed', 'canceled', 'failed']);
const terminalStatuses = new Set(['completed', 'canceled', 'failed']);
const resultActions = new Set(['status', 'alarms', 'images']);

export function taskTools(session, request, store) {
  let observation;
  function observe(result) {
    if (!taskStatuses.has(result.status)) return;
    observation = { taskId: session.taskId, status: result.status };
    if (!terminalStatuses.has(session.phase) && terminalStatuses.has(result.status)) session.phase = result.status;
  }

  return {
    get observation() { return observation; },
    deviceStatus: () => request('device_status'),
    async taskResult(action, limit) {
      if (!session.taskId || !resultActions.has(action)) throw new Error('无法查询未绑定的任务。');
      const result = await request(action, { taskId: session.taskId, ...(action === 'images' ? { limit: limit ?? 1 } : {}) });
      observe(result);
      return result;
    },
    async cancel(taskId) {
      const result = await request('cancel', { taskId });
      if (taskId === session.taskId && result.status !== 'accepted') {
        observe(result.status === 'cancelled' ? { ...result, status: 'canceled' } : result);
      }
      return result;
    },
    async interrupt(taskId) {
      if (!taskId || session.pending?.taskId !== taskId || session.phase !== 'draft') throw new Error('没有可用的打断确认。');
      session.pending = null;
      await store.save(session);
      return request('interrupt', { taskId });
    },
    async submit(command) {
      if (session.taskId || session.phase === 'dispatch_unknown') throw new Error('当前会话无法重复下发任务。');
      await store.checkpointDispatch({ ...session, pending: null, phase: 'dispatch_unknown' }, command);
      session.pending = null;
      session.phase = 'dispatch_unknown';
      let result;
      try {
        result = await request('create', command);
      } catch (error) {
        if (error instanceof DeviceError && error.notSent) {
          session.phase = 'draft';
          observation = { taskId: null, status: 'not_sent' };
        }
        throw error;
      }
      if (result.status === 'rejected') {
        session.phase = 'draft';
        observation = { taskId: null, status: 'rejected' };
      } else if (typeof result.taskId === 'string' && result.taskId.trim() && taskStatuses.has(result.status)) {
        session.taskId = result.taskId;
        session.phase = 'active';
        observe(result);
      }
      return result;
    }
  };
}

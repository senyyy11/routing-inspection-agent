import { DeviceError } from './device.js';
import { normalizeTaskStatus } from '../core/task-state.js';

const taskStatuses = new Set(['queued', 'accepted', 'running', 'completed', 'canceled', 'failed']);
const terminalStatuses = new Set(['completed', 'canceled', 'failed']);

export function taskTools(session, request, store, deviceId = session.deviceId) {
  return {
    deviceStatus: () => request('device_status'),
    async cancel(taskId, cause) {
      let result;
      try { result = await request('cancel', { taskId }); }
      catch (error) {
        if (error instanceof DeviceError && !error.notSent) {
          await store.observeTask(deviceId, taskId, { cancelState: 'unknown' });
        }
        throw error;
      }
      const status = normalizeTaskStatus(result.status);
      const reason = typeof result.reason === 'string' ? result.reason : status === 'canceled' ? cause : undefined;
      if (['accepted', 'pending', 'canceling', 'cancelling'].includes(status)) {
        await store.observeTask(deviceId, taskId, { cancelState: 'pending', reason });
      } else if (status === 'unknown') {
        await store.observeTask(deviceId, taskId, { cancelState: 'unknown', reason });
      } else if (terminalStatuses.has(status) || ['running', 'queued'].includes(status)) {
        await store.observeTask(deviceId, taskId, { status, reason });
      }
      return result;
    },
    async submit(command, summary, confirmationId, draftVersion = session.draftVersion ?? 0) {
      if (session.phase === 'dispatch_unknown') throw new Error('上一条下发待核实。');
      const id = await store.checkpointDispatch(session, command, summary, confirmationId, deviceId);
      session.phase = 'dispatch_unknown';
      let result;
      try {
        result = await request('create', { ...command, run_id: id, run_kind: 'one_off' });
      } catch (error) {
        if (error instanceof DeviceError && error.notSent) {
          await store.finishDispatch(session.id, id, { status: 'not_sent', reason: error.message });
          session.phase = 'draft';
        }
        throw error;
      }
      if (result.status === 'rejected') {
        await store.finishDispatch(session.id, id, { status: 'rejected', reason: result.reason });
        session.phase = 'draft';
      } else if (typeof result.taskId === 'string' && result.taskId.trim() && result.taskId.length <= 256 && taskStatuses.has(result.status)) {
        await store.finishDispatch(session.id, id, result);
        session.phase = 'draft';
        if ((session.draftVersion ?? 0) === draftVersion) {
          session.draft = {};
          session.taskDraft = null;
          session.draftDeviceId = null;
          session.draftSources = {};
          session.draftVersion = draftVersion + 1;
          session.clarification = null;
        }
        return { ...result, id };
      }
      return result;
    }
  };
}

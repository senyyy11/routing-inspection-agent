import { normalizeTaskStatus } from '../agent/task-state.js';
import { AGENT_SOURCE_ID, generateAgentTaskId } from '../agent/task-id.js';

const isDeviceError = error => error?.name === 'DeviceError';
const taskStatuses = new Set(['queued', 'accepted', 'running', 'completed', 'canceled', 'failed']);
const terminalStatuses = new Set(['completed', 'canceled', 'failed']);
const textId = value => typeof value === 'string' && value.trim() ? value.trim() : null;

export function taskTools(session, request, store, deviceId = session.deviceId) {
  return {
    deviceStatus: () => request('device_status'),
    async cancel(taskId, cause, options = {}) {
      let result;
      const scope = options?.cancel_scope, date = options?.date;
      try { result = await request('cancel', { taskId, ...(scope && { cancel_scope: scope }), ...(date && { date }) }); }
      catch (error) {
        if (isDeviceError(error) && !error.notSent) {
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
        result = await request('create', {
          ...command,
          global_detections: Array.isArray(command.global_detections) ? command.global_detections.slice(0, 1) : [],
          taskId: generateAgentTaskId(),
          is_daily: false,
          source_id: AGENT_SOURCE_ID
        });
      } catch (error) {
        if (isDeviceError(error) && error.notSent) {
          await store.finishDispatch(session.id, id, { status: 'not_sent', reason: error.message });
          session.phase = 'draft';
        }
        throw error;
      }
      const repliedTaskId = textId(result.taskId) ?? textId(result.task_id);
      if (result.status === 'rejected') {
        await store.finishDispatch(session.id, id, { status: 'rejected', reason: result.reason });
        session.phase = 'draft';
      } else if (repliedTaskId && repliedTaskId.length <= 256 && taskStatuses.has(result.status)) {
        const accepted = { ...result, taskId: repliedTaskId };
        await store.finishDispatch(session.id, id, accepted);
        session.phase = 'draft';
        if ((session.draftVersion ?? 0) === draftVersion) {
          session.draft = {};
          session.taskDraft = null;
          session.draftDeviceId = null;
          session.draftSources = {};
          session.draftVersion = draftVersion + 1;
          session.clarification = null;
        }
        return { ...accepted, id };
      }
      return result;
    }
  };
}

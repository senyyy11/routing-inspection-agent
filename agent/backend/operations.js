import { randomUUID } from 'node:crypto';
import { commandKey, prepare, priorities, stateLabels, taskLabels } from '../core/workflow.js';

const validity = 60 * 1000;
const choices = { submit: ['submit', 'dismiss', 'edit'], busy: ['queue', 'interrupt', 'dismiss', 'edit'],
  cancel: ['cancel', 'dismiss'] };
export const problem = (status, message) => Object.assign(new Error(message), { status });

export function issueConfirmation(session, proposal) {
  session.pending = {
    ...proposal, id: randomUUID(), state: 'proposed', deviceId: session.deviceId, draftVersion: session.draftVersion ?? 0,
    expiresAt: Date.now() + validity
  };
}

export function checkConfirmation(session, action) {
  const pending = session.pending;
  if (pending?.state !== 'proposed' || pending.id !== action.id || pending.expiresAt <= Date.now()
    || pending.deviceId !== session.deviceId || pending.draftVersion !== (session.draftVersion ?? 0)
    || !choices[pending.kind]?.includes(action.choice)) {
    throw problem(409, '这次确认已失效，请核对当前任务后重新确认。');
  }
  if (pending.kind === 'cancel'
    ? !pending.current && (session.taskId !== pending.taskId || ['completed', 'canceled', 'failed'].includes(session.phase))
    : session.taskId || session.phase !== 'draft') {
    throw problem(409, '任务状态已变化，请刷新后重新核对。');
  }
  return pending;
}

export async function executeConfirmation(session, action, tools, store, catalog) {
  const pending = checkConfirmation(session, action);
  const say = text => ({ text });
  const rejected = ['dismiss', 'edit'].includes(action.choice);
  const claimed = { ...pending, state: rejected ? 'rejected' : 'confirmed' };
  if (!await store.claimConfirmation({ ...session, pending: claimed }, pending.id)) {
    throw problem(409, '这张卡片已失效，请重新核对。');
  }
  session.pending = claimed;
  if (rejected) {
    session.pending = null;
    return say(action.choice === 'edit' ? '请在聊天中告诉我需要修改哪些参数。' : '已撤回这次操作提议。');
  }
  if (action.choice === 'cancel') {
    session.pending = null;
    if (pending.current) {
      const status = await tools.deviceStatus();
      if (status.state !== 'busy' || status.taskId !== pending.taskId) {
        return say('设备当前运行的任务已变化，请重新查询后确认。');
      }
    }
    const result = await tools.cancel(pending.taskId);
    const labels = { canceled: '已取消', cancelled: '已取消', accepted: '设备已接收取消请求',
      rejected: '设备拒绝取消', running: '设备报告任务仍在运行', queued: '设备报告任务仍在排队' };
    const reason = typeof result.reason === 'string' ? ` ${result.reason}` : '';
    const status = typeof result.status === 'string' && Object.hasOwn(labels, result.status)
      ? labels[result.status] : taskLabels[result.status] ?? '取消结果待核实';
    return say(`任务 ${pending.taskId}：${status}。${reason}`);
  }

  const command = prepare(session.draft, catalog);
  if (command.text) {
    session.pending = null;
    return command;
  }
  if (commandKey(command, session.draft.timing) !== pending.commandKey) {
    session.pending = null;
    return say('点位或任务配置已变化，请重新核对草稿。');
  }
  let dispatchMode = action.choice === 'queue' ? 'queue' : 'normal';
  let notice = '';
  if (session.draft.timing === 'immediate' && action.choice !== 'queue') {
    const status = await tools.deviceStatus();
    if (action.choice === 'interrupt' && status.state !== 'idle'
      && (status.state !== 'busy' || status.taskId !== pending.taskId || status.priority !== pending.priority)) {
      session.pending = null;
      return say('设备当前任务或优先级已变化，请重新核对草稿。');
    }
    if (status.state === 'busy') {
      if (typeof status.taskId !== 'string' || !status.taskId || !priorities.includes(status.priority)) {
        return say('设备未返回当前任务编号或优先级，暂无法确认打断。');
      }
      if (action.choice === 'interrupt') {
        const result = await tools.interrupt(pending.taskId);
        if (result.status !== 'interrupted') return say('设备未确认打断成功，新任务尚未下发。');
        notice = `原任务 ${pending.taskId} 已打断。`;
      } else {
        const comparison = priorities.indexOf(status.priority) - priorities.indexOf(command.priority);
        const question = comparison > 0 ? '当前任务优先级更高，是否仍要打断？也可让新任务排队。'
          : comparison < 0 ? '当前任务优先级更低，是否同意打断并提交新任务？也可选择排队。'
            : '两条任务优先级相同，新任务预计延后。请选择排队，或打断后提交新任务。';
        return {
          text: `设备正在执行任务 ${status.taskId}。${question}`,
          proposal: { kind: 'busy', taskId: status.taskId, priority: status.priority,
            details: pending.details, commandKey: pending.commandKey }
        };
      }
    } else if (['returning', 'charging'].includes(status.state)) {
      dispatchMode = 'queue';
      notice = `设备${stateLabels[status.state]}，预计充电完成后执行。`;
    } else if (status.state !== 'idle') {
      return say('设备当前状态未知，暂无法立即执行。');
    }
  }
  let result;
  try {
    result = await tools.submit({ ...command, dispatchMode });
  } catch (error) {
    if (action.choice !== 'interrupt' || !notice) throw error;
    console.error('Creation failed after interruption:', session.id, error.code ?? error.name);
    return say(notice + (session.phase === 'dispatch_unknown'
      ? '新任务下发结果待核实。' : '新任务未发送。'));
  }
  if (result.status === 'rejected') return say(`${notice}机器狗拒绝新任务：${result.reason ?? '原因未知'}。`);
  if (!session.taskId) return say(`${notice}未收到可确认的新任务编号或状态，请核实设备记录。`);
  const status = result.status === 'running' ? '已开始巡检' : taskLabels[result.status];
  return { text: `${notice}任务 ${result.taskId} ${status}。`,
    dispatch: { taskId: result.taskId, deviceId: session.deviceId, status: result.status } };
}

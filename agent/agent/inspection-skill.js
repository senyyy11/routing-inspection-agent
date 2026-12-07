import { priorities } from '../llm/output-validator.js';

export { priorities };
export const inspectionSkill = { name: '巡检', default_priority: 'normal',
  required_slots: ['target_device', 'skill', 'route', 'task_detections', 'execute_at', 'priority'],
  defaults: { execute_at: 'immediate', priority: 'normal' } };
export const priorityLabels = { low: '低', normal: '普通', high: '高' };

export function prioritySnapshot(draft, skill = inspectionSkill) {
  return { priority: draft.priority ?? skill.default_priority,
    priority_source: draft.priority_source ?? (draft.priority == null ? 'default' : 'user') };
}

export function priorityLabel(priority, source) {
  const label = Object.hasOwn(priorityLabels, priority) ? priorityLabels[priority] : null;
  if (!label) return '没有保存优先级';
  return source === 'default' ? `${label}（默认）` : source === 'user' ? `${label}（用户指定）` : `${label}（来源未记录）`;
}

export const stopPhrases = ['停', '停下', '急停', '算了', '取消'];

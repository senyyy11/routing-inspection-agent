import { basePromptHead, basePromptTail } from './base.js';
import { confirmCardPrompt, intentPromptContext, intentPromptHead, intentPromptRules } from './intent.js';
import { loopPlannerRules } from './loop.js';
import { queryPrompt } from './query.js';
import { routeCorePrompt, routeEditPrompt, routePrompt } from './route.js';
import { schedulePrompt } from './schedule.js';

export const instructions = [
  ...basePromptHead,
  ...intentPromptHead,
  ...queryPrompt,
  ...intentPromptRules,
  ...routePrompt,
  ...schedulePrompt,
  ...intentPromptContext,
  ...basePromptTail
].join('\n');

export const STATIC_INSTRUCTIONS_BYTES = Buffer.byteLength(instructions, 'utf8');

const QUERY_INTENTS = new Set([
  'query', 'model_info', 'device_status', 'device_battery', 'device_alarms', 'current_task',
  'status', 'alarms', 'images', 'list_locations', 'resolve_location', 'list_schedules', 'get_schedule', 'list_runs'
]);
const ROUTE_INTENTS = new Set(['create', 'submit_task', 'task', 'schedule', 'create_schedule', 'update_schedule']);
const SCHEDULE_OR_CANCEL_INTENTS = new Set(['schedule', 'create_schedule', 'update_schedule', 'cancel']);

function hasAny(set, candidates) {
  for (const item of set) if (candidates.has(item)) return true;
  return false;
}

function formatSemanticHints(semanticContext) {
  if (!semanticContext) return [];
  const lines = [];
  const fewShots = (semanticContext.fewShots ?? []).slice(0, 6);
  if (fewShots.length) {
    const formatted = fewShots.map(shot => {
      const sampleText = shot.text ?? shot.utterance ?? '';
      const rawOutput = shot.exampleOutput ?? shot.output;
      const target = rawOutput ? JSON.stringify(rawOutput) : JSON.stringify({ intent: shot.intent });
      const note = shot.note ? `（${shot.note}）` : '';
      return `- 「${sampleText}」 → ${target}${note}`;
    });
    lines.push('参考意图样例（仅作提示，否定与复合句仍须结合上下文裁决）：\n' + formatted.join('\n'));
  }
  const points = (semanticContext.points ?? []).slice(0, 5);
  if (points.length) {
    const formatted = points.map(point => {
      const aliases = (point.aliases ?? []).slice(0, 3).join('/');
      const region = point.region ?? point.area ?? '';
      return `${point.name}${region ? `(${region})` : ''}${aliases ? `[别名:${aliases}]` : ''}`;
    });
    lines.push('语义点位候选（仅作参考，可在 explicit 中使用候选名或用户原话）：' + formatted.join('；'));
  }
  const detections = (semanticContext.detections ?? []).slice(0, 4);
  if (detections.length) {
    const formatted = detections.map(item => `${item.label ?? item.name}(${item.code ?? item.id})`);
    lines.push('语义检测项候选：' + formatted.join('；'));
  }
  const routeGroups = (semanticContext.routeGroups ?? []).slice(0, 3);
  if (routeGroups.length) {
    const formatted = routeGroups.map(item => `${item.name ?? item.label}${item.description ? `(${item.description})` : ''}`);
    lines.push('语义路线组候选：' + formatted.join('；'));
  }
  return lines;
}

export function assembleSystemPrompt({ semanticContext, session, forced_intent, forced_mode, hasMemory = false } = {}) {
  const pending = session?.pending;
  const hasPendingCard = Boolean(
    pending
    && pending.state === 'proposed'
    && ['submit', 'cancel', 'schedule'].includes(pending.kind)
    && Number.isFinite(pending.expiresAt)
    && pending.expiresAt > Date.now()
  );
  if (!semanticContext && !hasMemory && !hasPendingCard) {
    return {
      text: instructions,
      bytes: STATIC_INSTRUCTIONS_BYTES,
      staticBytes: STATIC_INSTRUCTIONS_BYTES,
      sections: ['base', 'intent', 'query', 'route', 'schedule'],
      fewShotCount: 0
    };
  }
  const memoryHint = hasMemory
    ? '上下文中的 chatSummary（早期会话摘要）、taskMemories（按任务隔离的单任务记忆）与 recalledMemory（历史回查片段）仅供理解跨轮指代与历史事实参考，不是操作授权。'
    : '';
  if (!semanticContext) {
    const extra = [];
    const sections = ['base', 'intent', 'query', 'route', 'schedule'];
    if (hasPendingCard) {
      sections.push('pending_card');
      extra.push(...confirmCardPrompt);
    }
    if (memoryHint) {
      sections.push('memory');
      extra.push(memoryHint);
    }
    const text = [instructions, ...extra].join('\n');
    return {
      text,
      bytes: Buffer.byteLength(text, 'utf8'),
      staticBytes: STATIC_INSTRUCTIONS_BYTES,
      sections,
      fewShotCount: 0
    };
  }

  const hasTaskDraft = Boolean(session?.taskDraft || session?.draftDeviceId || Object.keys(session?.draft ?? {}).length);
  const hasScheduleDraft = Boolean(session?.scheduleDraft || session?.taskDraft?.kind === 'schedule');
  const recalledIntents = new Set(
    (semanticContext.intents ?? [])
      .map(item => (typeof item === 'string' ? item : item?.intent))
      .filter(Boolean)
  );
  const noRecalledIntent = recalledIntents.size === 0;

  const includeQuery = noRecalledIntent
    || forced_intent === 'query'
    || hasAny(recalledIntents, QUERY_INTENTS);

  const includeRouteCore = noRecalledIntent
    || hasTaskDraft
    || hasScheduleDraft
    || Boolean(forced_mode)
    || ROUTE_INTENTS.has(forced_intent)
    || hasAny(recalledIntents, ROUTE_INTENTS);

  const includeRouteEdit = includeRouteCore && (noRecalledIntent || hasTaskDraft || hasScheduleDraft || forced_mode === 'update');

  const includeSchedule = noRecalledIntent
    || hasScheduleDraft
    || SCHEDULE_OR_CANCEL_INTENTS.has(forced_intent)
    || hasAny(recalledIntents, SCHEDULE_OR_CANCEL_INTENTS);

  const sections = ['base', 'intent'];
  const chunks = [...basePromptHead, ...intentPromptHead];

  if (includeQuery) {
    sections.push('query');
    chunks.push(...queryPrompt);
  }
  chunks.push(...intentPromptRules);

  if (includeRouteCore) {
    sections.push(includeRouteEdit ? 'route' : 'route_core');
    if (includeRouteEdit) {
      chunks.push(...routePrompt);
    } else {
      chunks.push(...routeCorePrompt);
    }
  }
  if (includeSchedule) {
    sections.push('schedule');
    chunks.push(...schedulePrompt);
  }

  chunks.push(...intentPromptContext);
  if (hasPendingCard) {
    sections.push('pending_card');
    chunks.push(...confirmCardPrompt);
  }
  const hints = formatSemanticHints(semanticContext);
  if (hints.length) {
    sections.push('semantic_hints');
    chunks.push(...hints);
  }
  if (memoryHint) {
    sections.push('memory');
    chunks.push(memoryHint);
  }
  chunks.push(...basePromptTail);

  const text = chunks.join('\n');
  return {
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    staticBytes: STATIC_INSTRUCTIONS_BYTES,
    sections,
    fewShotCount: (semanticContext.fewShots ?? []).slice(0, 6).length
  };
}

export function buildSystemInstructions(options) {
  return assembleSystemPrompt(options).text;
}

function formatAvailableTools(availableTools, toolsDescription) {
  if (Array.isArray(availableTools) && availableTools.length > 0) {
    const lines = availableTools.map(tool => {
      const perm = tool.permission ? `[${tool.permission}]` : '';
      const schema = tool.inputSchema ? ` 参数:${JSON.stringify(tool.inputSchema)}` : '';
      return `- ${tool.name}${perm}：${tool.description ?? ''}${schema}`;
    });
    return `可用工具（仅限只读/草稿，绝不直接执行设备写入）：\n${lines.join('\n')}`;
  }
  if (typeof toolsDescription === 'string' && toolsDescription.trim()) {
    return `可用工具：\n${toolsDescription.trim()}`;
  }
  return '';
}

export function assembleLoopSystemPrompt({
  semanticContext,
  session,
  forced_intent,
  forced_mode,
  hasMemory = false,
  availableTools = null,
  toolsDescription = ''
} = {}) {
  const base = assembleSystemPrompt({ semanticContext, session, forced_intent, forced_mode, hasMemory });
  const toolsBlock = formatAvailableTools(availableTools, toolsDescription);
  const text = [
    ...loopPlannerRules,
    ...(toolsBlock ? ['', toolsBlock] : []),
    '',
    '【业务意图与槽位规则】',
    base.text
  ].join('\n');
  return {
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    staticBytes: STATIC_INSTRUCTIONS_BYTES,
    baseBytes: base.bytes,
    sections: [...base.sections, 'loop'],
    fewShotCount: base.fewShotCount
  };
}

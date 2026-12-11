import { availablePoints, capabilitiesOf, regionsOf, resolveLocation } from '../semantic/location-resolver.js';
import { catalogDetectionDefs } from '../route/route-selector.js';
import { triValue } from '../query/device-snapshot.js';
import { stateLabels, taskLabels } from '../task-state.js';

const DEVICE_STATE_LABELS = Object.freeze({
  ...stateLabels,
  unavailable: '状态不可用',
  unknown: '状态未知'
});

function localizeDeviceState(state) {
  if (typeof state === 'string' && Object.hasOwn(DEVICE_STATE_LABELS, state)) {
    return DEVICE_STATE_LABELS[state];
  }
  return state || '状态未知';
}

function localizeTaskStatus(status) {
  if (typeof status === 'string' && Object.hasOwn(taskLabels, status)) {
    return taskLabels[status];
  }
  if (status === 'unavailable') return '状态不可用';
  if (status === 'unknown') return '状态未知';
  return status || '状态未知';
}

function unwrapTri(field) {
  if (field === undefined || field === null) return undefined;
  if (typeof field === 'object' && !Array.isArray(field)) {
    if ('kind' in field && ['known', 'absent', 'not_provided'].includes(field.kind)) {
      return triValue(field);
    }
    if ('status' in field && ['known', 'absent', 'not_provided'].includes(field.status) && Object.keys(field).length <= 2) {
      return field.status === 'known' ? field.value : undefined;
    }
  }
  return field;
}

export const BUILTIN_TOOL_NAMES = Object.freeze({
  read: Object.freeze([
    'query_device_snapshot',
    'query_device_alarms',
    'query_task_live',
    'resolve_points',
    'list_points',
    'query_schedules',
    'recall_history',
    'get_task_memory'
  ]),
  draft: Object.freeze([
    'propose_task',
    'propose_cancel'
  ])
});

function resolveDevice(catalog, requested, fallbackDeviceId) {
  const devices = catalog?.devices ?? [];
  if (requested) {
    const trimmed = String(requested).trim();
    const matched = devices.find(d => d.id === trimmed || d.name === trimmed || d.aliases?.includes(trimmed));
    if (matched) return matched;
  }
  const fallback = devices.find(d => d.id === fallbackDeviceId);
  return fallback ?? (fallbackDeviceId ? { id: fallbackDeviceId, name: fallbackDeviceId } : null);
}

export function registerBuiltinTools(registry, deps = {}) {
  const getCatalog = ctx => ctx?.catalog ?? deps.catalog ?? { devices: [], points: [], detections: {} };
  const getTools = ctx => ctx?.tools ?? deps.tools ?? {};

  // 1. query_device_snapshot (read)
  registry.register({
    name: 'query_device_snapshot',
    permission: 'read',
    description: '查询机器狗实时状态、电量、当前任务与待执行队列。',
    inputSchema: {
      type: 'object',
      properties: {
        device: { type: 'string', maxLength: 100 }
      }
    },
    summarizeForUi: (_input, data) => {
      if (!data) return '未获取到设备状态';
      const label = data.deviceName ?? '设备';
      const state = localizeDeviceState(data.state);
      const battery = data.battery != null ? `，电量 ${data.battery}%` : '';
      return `已查询${label}状态：${state}${battery}`;
    },
    async handler(input, ctx) {
      const catalog = getCatalog(ctx);
      const target = resolveDevice(catalog, input.device, ctx?.session?.deviceId);
      if (!target) return { error: '未找到指定设备' };
      const reader = deps.readDeviceSnapshot ?? getTools(ctx).readDeviceSnapshot;
      if (typeof reader !== 'function') return { deviceName: target.name, state: 'unavailable' };
      const snapshot = await reader(target.id);
      const state = unwrapTri(snapshot?.state) ?? 'unknown';
      const rawBattery = unwrapTri(snapshot?.battery);
      const battery = typeof rawBattery === 'number' && Number.isFinite(rawBattery) ? rawBattery : null;
      const currentTask = unwrapTri(snapshot?.current_task) ?? null;
      const rawPending = unwrapTri(snapshot?.pending_tasks);
      const pendingTasks = Array.isArray(rawPending) ? rawPending : [];
      return {
        deviceName: target.name,
        state,
        battery,
        currentTask: currentTask ? {
          name: unwrapTri(currentTask.name) ?? unwrapTri(currentTask.taskName) ?? null,
          status: unwrapTri(currentTask.status) ?? null,
          priority: unwrapTri(currentTask.priority) ?? null,
          progress: unwrapTri(currentTask.progress) ?? null
        } : null,
        pendingCount: pendingTasks.length,
        freshness: snapshot?.freshness ?? 'live'
      };
    }
  });

  // 2. query_device_alarms (read)
  registry.register({
    name: 'query_device_alarms',
    permission: 'read',
    description: '查询指定机器狗的设备级告警列表。',
    inputSchema: {
      type: 'object',
      properties: {
        device: { type: 'string', maxLength: 100 }
      }
    },
    summarizeForUi: (_input, data) => {
      if (!data) return '未获取到设备告警';
      const label = data.deviceName ?? '设备';
      if (!Array.isArray(data.alarms)) return `${label}未提供可查询的告警数据`;
      return `${label}当前告警 ${data.alarms.length} 条`;
    },
    async handler(input, ctx) {
      const catalog = getCatalog(ctx);
      const target = resolveDevice(catalog, input.device, ctx?.session?.deviceId);
      if (!target) return { error: '未找到指定设备' };
      const reader = deps.deviceAlarms ?? getTools(ctx).deviceAlarms;
      if (typeof reader !== 'function') return { deviceName: target.name, alarms: null };
      const result = await reader(target.id);
      return {
        deviceName: target.name,
        status: result?.status ?? 'unknown',
        alarms: Array.isArray(result?.alarms) ? result.alarms : null
      };
    }
  });

  // 3. query_task_live (read)
  registry.register({
    name: 'query_task_live',
    permission: 'read',
    description: '查询指定任务的实时状态进度、任务告警或抓拍图片。limit 默认 1（仅取最近 1 次执行结果/1 张图片）；用户明确要求最近 N 次执行结果或 N 张图片时才传 N。',
    inputSchema: {
      type: 'object',
      required: ['taskId', 'kind'],
      properties: {
        taskId: { type: 'string', maxLength: 256 },
        device: { type: 'string', maxLength: 100 },
        kind: { type: 'string', enum: ['status', 'alarms', 'images'] },
        limit: { type: 'integer', minimum: 1, maximum: 50 }
      }
    },
    summarizeForUi: (input, data) => {
      if (!data) return '未获取到任务实时信息';
      if (input.kind === 'images') return `已查询任务抓拍图片，共 ${data.total ?? data.images?.length ?? 0} 张`;
      if (input.kind === 'alarms') return `已查询任务告警，共 ${Array.isArray(data.alarms) ? data.alarms.length : 0} 条`;
      return `已查询任务状态：${localizeTaskStatus(data.status)}${data.progress != null ? `（进度 ${data.progress}%）` : ''}`;
    },
    async handler(input, ctx) {
      const catalog = getCatalog(ctx);
      const target = resolveDevice(catalog, input.device, ctx?.session?.deviceId);
      const reader = deps.readTask ?? getTools(ctx).readTask;
      if (typeof reader !== 'function') return { status: 'unavailable' };
      const result = await reader(
        { taskId: input.taskId, deviceId: target?.id ?? ctx?.session?.deviceId },
        input.kind,
        input.limit ?? 1
      );
      return {
        status: result?.status ?? 'unknown',
        progress: result?.progress ?? null,
        results: Array.isArray(result?.results) ? result.results : undefined,
        executions: Array.isArray(result?.executions) ? result.executions : undefined,
        alarms: Array.isArray(result?.alarms) ? result.alarms : undefined,
        total: result?.total ?? undefined,
        images: Array.isArray(result?.images)
          ? result.images.map(({ label, url }) => ({ label: label ?? null, url: typeof url === 'string' && !url.startsWith('data:') ? url : '[image]' }))
          : undefined
      };
    }
  });

  // 4. resolve_points (read)
  registry.register({
    name: 'resolve_points',
    permission: 'read',
    description: '结合词法与语义候选解析用户口语提到的巡检点位。',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', maxLength: 100 },
        region: { type: 'string', maxLength: 50 },
        device: { type: 'string', maxLength: 100 }
      }
    },
    summarizeForUi: (input, data) => {
      const count = data?.candidates?.length ?? 0;
      return `解析点位「${input.query}」：状态 ${data?.status ?? 'unknown'}，命中 ${count} 个候选`;
    },
    async handler(input, ctx) {
      const catalog = getCatalog(ctx);
      const target = resolveDevice(catalog, input.device, ctx?.session?.deviceId);
      let semanticCandidates;
      const matcher = deps.semanticMatcher ?? ctx?.semanticMatcher;
      if (matcher?.matchPoints) {
        const matched = await matcher.matchPoints(input.query, catalog.points ?? [], {
          deviceId: target?.id,
          region: input.region,
          signal: ctx?.signal
        }).catch(() => null);
        semanticCandidates = matched?.candidates;
      }
      const resolver = deps.resolveLocation ?? resolveLocation;
      const resolved = resolver(input.query, catalog.points ?? [], {
        deviceId: target?.id,
        region: input.region,
        thresholds: catalog.locationThresholds,
        semanticCandidates
      });
      return {
        query: input.query,
        status: resolved.status,
        candidates: (resolved.candidates ?? []).map(c => ({
          name: c.name,
          number: c.number,
          region: c.region,
          regions: c.regions,
          type: c.type,
          score: c.score,
          match_by: c.match_by
        }))
      };
    }
  });

  // 5. list_points (read)
  registry.register({
    name: 'list_points',
    permission: 'read',
    maxResultBytes: 8192,
    description: '按区域、检测能力或设备列出可用巡检点位，并动态汇总可检测项与能力清单边界说明。',
    inputSchema: {
      type: 'object',
      properties: {
        region: { type: 'string', maxLength: 50 },
        detection: { type: 'string', maxLength: 50 },
        device: { type: 'string', maxLength: 100 }
      }
    },
    summarizeForUi: (_input, data) => {
      const count = data?.count ?? 0;
      const detCount = Array.isArray(data?.detections) ? data.detections.length : 0;
      return detCount > 0
        ? `已列出可用点位 ${count} 个，涉及 ${detCount} 项检测能力`
        : `已列出可用点位 ${count} 个`;
    },
    async handler(input, ctx) {
      const catalog = getCatalog(ctx);
      const defs = catalogDetectionDefs(catalog);
      const detectionLabels = catalog.detections ?? {};
      const target = resolveDevice(catalog, input.device, ctx?.session?.deviceId);
      let pts = availablePoints(catalog.points ?? [], { deviceId: target?.id, region: input.region });
      const withDetectionSuffix = name => (/检测$|报警$/u.test(name) ? name : `${name}检测`);
      if (input.detection) {
        const wanted = String(input.detection).trim();
        const matchedDef = Object.values(defs).find(d => d.code === wanted || d.name === wanted || `${d.name}检测` === wanted);
        if (matchedDef?.enabled === false) {
          return {
            deviceId: target?.id ?? null,
            deviceName: target?.name ?? null,
            count: 0,
            regions: [],
            detections: [],
            points: [],
            capabilityNote: `${withDetectionSuffix(matchedDef.name)}当前机器狗暂不支持，待设备侧开放后即可使用。`
          };
        }
        if (matchedDef && (matchedDef.scope === 'global' || matchedDef.scope === 'always_on')) {
          // Global / always-on capabilities apply across all available points.
        } else {
          const code = matchedDef?.code ?? wanted;
          pts = pts.filter(p => capabilitiesOf(p).includes(code) || p.detection === wanted || detectionLabels[p.detection] === wanted);
        }
      }
      const regions = [...new Set(pts.flatMap(regionsOf))];
      const enabledDefs = Object.values(defs).filter(d => d.enabled !== false);
      const pointDefs = enabledDefs.filter(d => d.scope === 'point');
      const globalDefs = enabledDefs.filter(d => d.scope === 'global');
      const alwaysOnDefs = enabledDefs.filter(d => d.scope === 'always_on');
      const emptyPointCapLabel = globalDefs.length > 0 ? '无点位级检测（仅支持全局检测）' : '无点位级检测（仅常规巡检）';
      const noteParts = [];
      if (pointDefs.length) {
        noteParts.push(`点位级检测支持${pointDefs.map(d => withDetectionSuffix(d.name ?? detectionLabels[d.code] ?? d.code)).join('、')}（仅在对应支持点位执行）`);
      }
      if (globalDefs.length) {
        noteParts.push(`全局可选检测支持${globalDefs.map(d => withDetectionSuffix(d.name ?? detectionLabels[d.code] ?? d.code)).join('、')}（全程沿途）`);
      } else {
        noteParts.push('当前暂无额外启用的全局可选检测');
      }
      if (alwaysOnDefs.length) {
        noteParts.push(`${alwaysOnDefs.map(d => withDetectionSuffix(d.name ?? detectionLabels[d.code] ?? d.code)).join('、')}为机器狗默认全程开启项`);
      }
      const detections = enabledDefs.map(d => ({
        code: d.code,
        label: d.name ?? detectionLabels[d.code] ?? d.code,
        scope: d.scope,
        defaultOn: Boolean(d.defaultOn)
      }));
      return {
        deviceId: target?.id ?? null,
        deviceName: target?.name ?? null,
        count: pts.length,
        regions,
        detections,
        points: pts.map(p => {
          const caps = capabilitiesOf(p);
          const ptRegions = regionsOf(p);
          return {
            name: p.name,
            number: p.number ?? null,
            region: ptRegions.join('、') || p.region || p.area || null,
            regions: ptRegions,
            capabilities: caps,
            detection: caps.length ? caps.map(c => defs[c]?.name ?? detectionLabels[c] ?? c).join('、') : emptyPointCapLabel,
            detectionCode: caps[0] ?? null,
            hasCoords: Boolean(
              (Number.isFinite(p.coords?.lat) && Number.isFinite(p.coords?.lng))
              || (Number.isFinite(p.lat) && Number.isFinite(p.lng))
            )
          };
        }),
        capabilityNote: `${noteParts.join('；')}。`
      };
    }
  });

  // 6. query_schedules (read)
  registry.register({
    name: 'query_schedules',
    permission: 'read',
    description: '查询定时巡检规则列表或执行记录。每日任务（isDaily）读设备端最近 limit 次执行结果，其余定时任务读平台任务数据区；limit 默认 1，用户明确要求最近 N 次时才传 N。',
    inputSchema: {
      type: 'object',
      properties: {
        scheduleId: { type: 'string', maxLength: 100 },
        includeRuns: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 50 }
      }
    },
    summarizeForUi: (_input, data) => `已查询定时规则，共 ${data?.count ?? 0} 条`,
    async handler(input, ctx) {
      const schedules = deps.schedules;
      if (!schedules) return { enabled: false, count: 0, schedules: [] };
      const limit = input.limit ?? 1;
      if (input.scheduleId && schedules.get) {
        const rule = await schedules.get(input.scheduleId);
        let runs, executions;
        if (input.includeRuns && rule?.is_daily && rule.device_task_id && typeof getTools(ctx).readTask === 'function') {
          try {
            const live = await getTools(ctx).readTask({ taskId: rule.device_task_id, deviceId: rule.device_id, scheduleId: rule.id }, 'status', limit);
            executions = Array.isArray(live?.executions) ? live.executions : live ? [live] : undefined;
          } catch { /* fall back to the archived task data area */ }
        }
        if (input.includeRuns && schedules.runs) runs = await schedules.runs(input.scheduleId, { limit });
        return { enabled: Boolean(schedules.enabled), count: rule ? 1 : 0, schedule: rule, runs, executions };
      }
      const list = schedules.list ? await schedules.list(false) : [];
      return {
        enabled: Boolean(schedules.enabled),
        count: list.length,
        schedules: list.slice(0, 10).map(item => ({
          id: item.id,
          state: item.state,
          deviceId: item.device_id ?? item.deviceId,
          isDaily: Boolean(item.is_daily),
          deviceTaskId: item.device_task_id ?? null,
          deviceSyncState: item.device_sync_state ?? null,
          recurrence: item.config?.timing?.label ?? null,
          points: item.config?.routeSnapshot?.names?.map(n => n.name) ?? []
        }))
      };
    }
  });

  // 7. recall_history (read)
  registry.register({
    name: 'recall_history',
    permission: 'read',
    description: '通过语义与词法混合检索回查本会话历史对话与任务事件结论。',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', maxLength: 200 },
        topK: { type: 'integer', minimum: 1, maximum: 10 }
      }
    },
    summarizeForUi: (_input, data) => `历史记忆回查命中 ${data?.count ?? 0} 条片段`,
    async handler(input, ctx) {
      const recallFn = deps.recall ?? ctx?.recall;
      let items = [];
      if (typeof recallFn === 'function') {
        items = await recallFn({ query: input.query, topK: input.topK ?? 4 });
      } else if (deps.memoryRecall?.searchHistory && ctx?.session?.id) {
        items = await deps.memoryRecall.searchHistory({
          chatId: ctx.session.id,
          query: input.query,
          topK: input.topK ?? 4,
          signal: ctx?.signal
        });
      }
      return {
        count: Array.isArray(items) ? items.length : 0,
        items: (Array.isArray(items) ? items : []).map(item => ({
          source: item.source ?? 'turn',
          text: item.text ?? '',
          score: item.score ?? null
        }))
      };
    }
  });

  // 8. get_task_memory (read)
  registry.register({
    name: 'get_task_memory',
    permission: 'read',
    description: '读取本会话内单个或多个任务的隔离任务记忆（参数、状态变更、结果、告警与图片摘要）。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', maxLength: 256 },
        limit: { type: 'integer', minimum: 1, maximum: 10 }
      }
    },
    summarizeForUi: (_input, data) => `已读取任务记忆 ${data?.count ?? 0} 条`,
    async handler(input, ctx) {
      const memStore = deps.memoryStore ?? getTools(ctx).memoryStore;
      if (input.taskId && memStore?.getTaskMemory) {
        const record = await memStore.getTaskMemory(input.taskId);
        const list = record ? [record.memory ?? record] : [];
        return { count: list.length, memories: list };
      }
      if (memStore?.listTaskMemories && ctx?.session?.id) {
        const rows = await memStore.listTaskMemories(ctx.session.id, { limit: input.limit ?? 5 });
        const list = rows.map(r => r.memory ?? r);
        return { count: list.length, memories: list };
      }
      const fromContext = Array.isArray(ctx?.taskMemories) ? ctx.taskMemories : [];
      const filtered = input.taskId
        ? fromContext.filter(m => m.taskId === input.taskId || m.deviceTaskId === input.taskId)
        : fromContext.slice(0, input.limit ?? 5);
      return { count: filtered.length, memories: filtered };
    }
  });

  // 9. propose_task (draft ONLY — never writes to device!)
  registry.register({
    name: 'propose_task',
    permission: 'draft',
    description: '生成巡检任务草稿或确认提议（绝不直接下发设备，必须进入人工确认卡流程）。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['new', 'update'] },
        device: { type: 'string', maxLength: 100 },
        points: { type: 'array' },
        detections: { type: 'array' },
        global_detections: { type: 'array' },
        timing: { type: 'string', enum: ['immediate', 'scheduled'] },
        startAt: { type: 'string', maxLength: 100 },
        count: { type: 'integer', minimum: 1, maximum: 20 },
        priority: { type: 'string', enum: ['low', 'normal', 'high'] }
      }
    },
    summarizeForUi: () => '已生成巡检任务草稿提议，等待用户确认',
    async handler(input, ctx) {
      const catalog = getCatalog(ctx);
      const target = resolveDevice(catalog, input.device, ctx?.session?.deviceId);
      return {
        proposalOnly: true,
        kind: 'submit_task',
        mode: input.mode ?? 'new',
        deviceName: target?.name ?? null,
        points: Array.isArray(input.points) ? input.points : [],
        detections: Array.isArray(input.detections) ? input.detections : undefined,
        global_detections: Array.isArray(input.global_detections) ? input.global_detections : undefined,
        timing: input.timing ?? 'immediate',
        startAt: input.startAt ?? null,
        count: input.count ?? 1,
        priority: input.priority ?? 'normal'
      };
    }
  });

  // 10. propose_cancel (draft ONLY — never cancels on device!)
  registry.register({
    name: 'propose_cancel',
    permission: 'draft',
    description: '生成取消任务提议（绝不直接执行取消，必须进入人工确认卡流程）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', enum: ['bound', 'current', 'ambiguous'] },
        taskId: { type: 'string', maxLength: 256 },
        device: { type: 'string', maxLength: 100 }
      }
    },
    summarizeForUi: () => '已生成取消任务提议，等待用户确认',
    async handler(input, ctx) {
      const catalog = getCatalog(ctx);
      const targetDevice = resolveDevice(catalog, input.device, ctx?.session?.deviceId);
      return {
        proposalOnly: true,
        kind: 'cancel',
        target: input.target ?? 'current',
        taskId: input.taskId ?? null,
        deviceName: targetDevice?.name ?? null
      };
    }
  });

  return registry;
}

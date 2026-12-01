import { scoreLexical } from '../semantic/lexical-fallback.js';

const TERMINAL_STATUSES = new Set(['completed', 'canceled', 'cancelled', 'failed', 'rejected', 'not_sent']);
const MAX_HISTORY_ENTRIES = 20;
const MAX_RECENT_IMAGES = 5;

const EARLIEST_PATTERNS = /最早|第一[单趟次个]|最先|开头那[单趟个]|先前第一/;
const LATEST_PATTERNS = /刚才|上一[单趟个]|最近那[单趟个]|最新那[单趟个]|最后那[单趟个]|这[单趟]/;

function normalizeStatus(status) {
  if (typeof status !== 'string') return 'unknown';
  const trimmed = status.trim().toLowerCase();
  if (trimmed === 'cancelled') return 'canceled';
  return trimmed || 'unknown';
}

function dedupeStrings(existing = [], incoming = []) {
  const seen = new Set();
  const merged = [];
  for (const list of [existing, incoming]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item !== 'string') continue;
      const cleaned = item.trim();
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      merged.push(cleaned);
    }
  }
  return merged;
}

function extractPoints(task = {}) {
  const commandPoints = Array.isArray(task.command?.points) ? task.command.points : [];
  const summaryLocations = Array.isArray(task.summary?.locations) ? task.summary.locations : [];
  const summaryPointNames = Array.isArray(task.summary?.points) ? task.summary.points : [];
  const directPoints = Array.isArray(task.points) ? task.points : [];

  if (summaryLocations.length > 0) {
    return summaryLocations.map((loc, idx) => ({
      pointId: loc.point_id ?? loc.pointId ?? commandPoints[idx]?.pointId ?? null,
      name: loc.name ?? summaryPointNames[idx] ?? commandPoints[idx]?.pointId ?? null,
      detection: loc.detection ?? commandPoints[idx]?.detection ?? null
    }));
  }
  if (commandPoints.length > 0) {
    return commandPoints.map((pt, idx) => ({
      pointId: pt.pointId ?? pt.point_id ?? null,
      name: summaryPointNames[idx] ?? pt.name ?? pt.pointId ?? null,
      detection: pt.detection ?? null
    }));
  }
  if (directPoints.length > 0) {
    return directPoints.map(pt => (
      typeof pt === 'string'
        ? { pointId: null, name: pt, detection: null }
        : {
          pointId: pt.pointId ?? pt.point_id ?? null,
          name: pt.name ?? pt.pointId ?? pt.point_id ?? null,
          detection: pt.detection ?? null
        }
    ));
  }
  return summaryPointNames.map(name => ({ pointId: null, name: String(name), detection: null }));
}

function buildCompactSummary(record) {
  const parts = [];
  const idLabel = record.deviceTaskId || record.taskId;
  if (idLabel) parts.push(`任务 ${idLabel}`);
  if (record.deviceId) parts.push(`设备 ${record.deviceId}`);
  const pointNames = record.params?.pointNames ?? [];
  if (pointNames.length) parts.push(`点位：${pointNames.join('→')}`);
  const detections = record.params?.detections ?? [];
  if (detections.length) parts.push(`检测：${detections.join('、')}`);
  if (record.status) parts.push(`状态：${record.status}`);
  if (record.results?.length) parts.push(`结果：${record.results.slice(-3).join('；')}`);
  if (record.alarms?.length) parts.push(`告警：${record.alarms.slice(-3).join('；')}`);
  if (record.images?.total > 0) parts.push(`抓拍：${record.images.total}张`);
  return parts.join(' | ');
}

function unwrapMemory(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.memory && typeof entry.memory === 'object') {
    return {
      ...structuredClone(entry.memory),
      taskId: entry.memory.taskId ?? entry.taskId ?? null,
      chatId: entry.memory.chatId ?? entry.chatId ?? null,
      updatedAt: entry.updatedAt ?? entry.memory.updatedAt ?? null
    };
  }
  return structuredClone(entry);
}

export function isTerminalTaskStatus(status) {
  return TERMINAL_STATUSES.has(normalizeStatus(status));
}

export function createTaskMemoryRecord(task = {}) {
  const ts = task.createdAt ?? new Date().toISOString();
  const status = normalizeStatus(task.status ?? 'dispatch_unknown');
  const points = extractPoints(task);
  const pointNames = points.map(p => p.name).filter(Boolean);
  const detections = [...new Set(points.map(p => p.detection).filter(Boolean))];
  const command = task.command ?? {};
  const summary = task.summary ?? {};

  const record = {
    taskId: task.id ?? task.localTaskId ?? task.taskId ?? null,
    deviceTaskId: task.deviceTaskId ?? (task.id && task.taskId && task.taskId !== task.id ? task.taskId : task.taskId ?? null),
    deviceId: task.deviceId ?? null,
    status,
    createdAt: ts,
    params: {
      points,
      pointNames,
      detections,
      startAt: command.startAt ?? summary.time ?? task.startAt ?? null,
      count: command.count ?? summary.count ?? task.count ?? 1,
      priority: command.priority ?? summary.priority ?? task.priority ?? 'normal',
      deviceName: summary.device ?? task.deviceName ?? null
    },
    status_history: [
      { status, ts, reason: typeof task.reason === 'string' && task.reason.trim() ? task.reason.trim() : null }
    ],
    results: dedupeStrings([], task.results),
    alarms: dedupeStrings([], task.alarms),
    images: {
      total: Number(task.images?.total ?? (Array.isArray(task.images) ? task.images.length : 0)) || 0,
      recent: []
    },
    progress: task.progress ?? null,
    summary: ''
  };
  record.summary = buildCompactSummary(record);
  return record;
}

export function mergeTaskObservation(existing, evidence = {}) {
  const base = existing ? unwrapMemory(existing) : createTaskMemoryRecord(evidence);
  const ts = evidence.ts ?? new Date().toISOString();

  if (typeof evidence.taskId === 'string' && evidence.taskId.trim()) {
    base.deviceTaskId = evidence.taskId.trim();
  }
  if (typeof evidence.deviceTaskId === 'string' && evidence.deviceTaskId.trim()) {
    base.deviceTaskId = evidence.deviceTaskId.trim();
  }
  if (typeof evidence.deviceId === 'string' && evidence.deviceId.trim() && !base.deviceId) {
    base.deviceId = evidence.deviceId.trim();
  }

  const nextStatus = evidence.status ? normalizeStatus(evidence.status) : base.status;
  const reason = typeof evidence.reason === 'string' && evidence.reason.trim() ? evidence.reason.trim() : null;
  const lastEntry = base.status_history[base.status_history.length - 1];

  if (evidence.status && nextStatus !== 'unknown') {
    base.status = nextStatus;
    if (!lastEntry || lastEntry.status !== nextStatus || (reason && lastEntry.reason !== reason)) {
      base.status_history = [...base.status_history, { status: nextStatus, ts, reason }].slice(-MAX_HISTORY_ENTRIES);
    }
  } else if (evidence.cancelState) {
    const cancelLabel = `cancel_${evidence.cancelState}`;
    if (!lastEntry || lastEntry.status !== cancelLabel) {
      base.status_history = [...base.status_history, { status: cancelLabel, ts, reason }].slice(-MAX_HISTORY_ENTRIES);
    }
  }

  if (evidence.progress !== undefined && evidence.progress !== null) {
    base.progress = evidence.progress;
  }
  if (Array.isArray(evidence.results) && evidence.results.length > 0) {
    base.results = dedupeStrings(base.results, evidence.results);
  }
  if (Array.isArray(evidence.alarms) && evidence.alarms.length > 0) {
    base.alarms = dedupeStrings(base.alarms, evidence.alarms);
  }

  base.summary = buildCompactSummary(base);
  return base;
}

export function mergeTaskReport(existing, action, report = {}) {
  const base = existing ? unwrapMemory(existing) : createTaskMemoryRecord(report);
  const ts = report.ts ?? new Date().toISOString();

  if (action === 'status') {
    return mergeTaskObservation(base, {
      status: report.status !== 'unknown' ? report.status : undefined,
      progress: report.progress,
      results: report.results,
      reason: report.reason,
      ts
    });
  }

  if (action === 'alarms') {
    const next = mergeTaskObservation(base, {
      status: report.status !== 'unknown' ? report.status : undefined,
      alarms: Array.isArray(report.alarms) ? report.alarms : [],
      ts
    });
    if (Array.isArray(report.alarms)) {
      next.alarmsCheckedAt = ts;
      if (report.alarms.length === 0 && next.alarms.length === 0) {
        next.alarmsEmpty = true;
      }
    }
    next.summary = buildCompactSummary(next);
    return next;
  }

  if (action === 'images') {
    const next = mergeTaskObservation(base, {
      status: report.status !== 'unknown' ? report.status : undefined,
      ts
    });
    const rawImages = Array.isArray(report.images) ? report.images : [];
    const recent = rawImages.slice(0, MAX_RECENT_IMAGES).map(img => ({
      label: typeof img?.label === 'string' ? img.label : null,
      url: typeof img?.url === 'string' && !img.url.startsWith('data:') ? img.url.slice(0, 300) : '[inline-image]'
    }));
    const reportedTotal = Number(report.total);
    next.images = {
      total: Number.isSafeInteger(reportedTotal) && reportedTotal >= rawImages.length
        ? reportedTotal
        : Math.max(next.images?.total ?? 0, rawImages.length),
      recent: recent.length > 0 ? recent : (next.images?.recent ?? [])
    };
    next.summary = buildCompactSummary(next);
    return next;
  }

  base.summary = buildCompactSummary(base);
  return base;
}

export function selectRelevantTaskMemories(taskMemories = [], { activeTasks = [], text = '', maxCount = 4 } = {}) {
  const records = (Array.isArray(taskMemories) ? taskMemories : [])
    .map(unwrapMemory)
    .filter(Boolean);

  if (records.length === 0) return [];

  const activeIdSet = new Set();
  for (const task of Array.isArray(activeTasks) ? activeTasks : []) {
    if (!task) continue;
    if (typeof task === 'string') activeIdSet.add(task);
    else {
      if (task.id) activeIdSet.add(String(task.id));
      if (task.taskId) activeIdSet.add(String(task.taskId));
      if (task.deviceTaskId) activeIdSet.add(String(task.deviceTaskId));
    }
  }

  const keyOf = rec => String(rec.taskId ?? rec.deviceTaskId ?? '');
  const isPinned = rec => (
    !isTerminalTaskStatus(rec.status)
    || activeIdSet.has(String(rec.taskId ?? ''))
    || (rec.deviceTaskId && activeIdSet.has(String(rec.deviceTaskId)))
  );

  // Chronological order (oldest -> newest) for ordinal references
  const chronological = records.slice().sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));

  const selected = new Map();
  const add = (rec, reason, pinned = false) => {
    const key = keyOf(rec);
    if (!key) return;
    const prev = selected.get(key);
    if (prev) {
      prev.pinned = prev.pinned || pinned;
      return;
    }
    selected.set(key, {
      ...structuredClone(rec),
      pinned,
      selectionReason: reason
    });
  };

  // 1. Active / unfinished tasks are ALWAYS pinned (never trimmed)
  for (const rec of records) {
    if (isPinned(rec)) add(rec, 'active', true);
  }

  const query = String(text ?? '').trim();
  const remainingSlots = () => Math.max(0, maxCount - [...selected.values()].filter(r => !r.pinned).length);

  if (query) {
    // 2. Direct taskId / deviceTaskId reference
    for (const rec of records) {
      if ((rec.taskId && query.includes(String(rec.taskId)))
        || (rec.deviceTaskId && query.includes(String(rec.deviceTaskId)))) {
        add(rec, 'id_mention', false);
      }
    }

    // 3. Ordinal references ("最早那单", "刚才那单")
    if (EARLIEST_PATTERNS.test(query) && chronological.length > 0 && remainingSlots() > 0) {
      add(chronological[0], 'earliest_ref', false);
    }
    if (LATEST_PATTERNS.test(query) && chronological.length > 0 && remainingSlots() > 0) {
      add(chronological[chronological.length - 1], 'latest_ref', false);
    }

    // 4. Lexical match against each task's isolated points, detections, results, and alarms
    if (remainingSlots() > 0) {
      const candidates = records.filter(rec => !selected.has(keyOf(rec)));
      if (candidates.length > 0) {
        const docs = candidates.map(rec => ({
          id: keyOf(rec),
          text: [
            rec.deviceTaskId,
            rec.taskId,
            ...(rec.params?.pointNames ?? []),
            ...(rec.params?.detections ?? []),
            ...(rec.results ?? []),
            ...(rec.alarms ?? []),
            rec.summary
          ].filter(Boolean).join(' '),
          terms: [...(rec.params?.pointNames ?? []), rec.deviceTaskId, rec.taskId].filter(Boolean),
          rec
        }));
        const ranked = scoreLexical(query, docs).filter(hit => hit.score >= 0.35);
        for (const hit of ranked) {
          if (remainingSlots() <= 0) break;
          add(hit.doc.rec, 'content_match', false);
        }
      }
    }
  }

  return [...selected.values()];
}

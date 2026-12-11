import { randomUUID } from 'node:crypto';
import { assign, createActor, setup } from 'xstate';

export const WORKING_STATE_IDLE_TTL_MS = 5 * 60_000;
export const MAX_SUSPENDED_TURNS = 2;
export const MAX_ARCHIVED_DRAFTS = 5;
export const RECENT_EXPIRED_ARCHIVE_WINDOW_MS = 10 * 60_000;

const DRAFT_REFERENCE_PATTERNS = /刚才|刚刚|上次|之前|草稿|过期|卡片|重新|恢复|核对|确认|下发|点位|路线|检测|巡检|定时/;

export const workingStateMachine = setup({
  guards: {
    shouldArchiveFromSuspend: ({ context }) => (context.suspendedTurns ?? 0) + 1 >= MAX_SUSPENDED_TURNS,
    isIdleExpired: ({ context, event }) =>
      Number.isFinite(context.lastActivityAt)
      && context.lastActivityAt > 0
      && Number.isFinite(event.now)
      && (event.now - context.lastActivityAt) >= (event.idleTtlMs ?? WORKING_STATE_IDLE_TTL_MS),
    isCardExpired: ({ context, event }) =>
      Number.isFinite(context.cardExpiresAt)
      && context.cardExpiresAt > 0
      && Number.isFinite(event.now)
      && context.cardExpiresAt <= event.now
  },
  actions: {
    markCollecting: assign(({ context, event }) => ({
      draftId: event.draftId ?? context.draftId ?? null,
      cardId: null,
      cardExpiresAt: null,
      lastActivityAt: Number.isFinite(event.now) ? event.now : Date.now(),
      suspendedTurns: 0,
      lastDemoteReason: null
    })),
    markAwaitingConfirmation: assign(({ context, event }) => ({
      draftId: event.draftId ?? context.draftId ?? null,
      cardId: event.cardId ?? null,
      cardExpiresAt: Number.isFinite(event.cardExpiresAt) ? event.cardExpiresAt : null,
      lastActivityAt: Number.isFinite(event.now) ? event.now : Date.now(),
      suspendedTurns: 0,
      lastDemoteReason: null
    })),
    markSuspended: assign(({ context, event }) => ({
      suspendedTurns: (context.suspendedTurns ?? 0) + 1,
      lastActivityAt: Number.isFinite(event.now) ? event.now : Date.now()
    })),
    markArchived: assign(({ context, event }) => ({
      draftId: null,
      cardId: null,
      cardExpiresAt: null,
      lastActivityAt: Number.isFinite(event.now) ? event.now : Date.now(),
      suspendedTurns: 0,
      lastDemoteReason: event.reason ?? context.lastDemoteReason ?? 'expired'
    })),
    markIdle: assign(({ event }) => ({
      draftId: null,
      cardId: null,
      cardExpiresAt: null,
      lastActivityAt: Number.isFinite(event.now) ? event.now : Date.now(),
      suspendedTurns: 0,
      lastDemoteReason: null
    }))
  }
}).createMachine({
  id: 'workingState',
  initial: 'idle',
  context: {
    draftId: null,
    cardId: null,
    cardExpiresAt: null,
    lastActivityAt: 0,
    suspendedTurns: 0,
    lastDemoteReason: null
  },
  states: {
    idle: {
      on: {
        DRAFT_UPDATED: { target: 'collecting', actions: 'markCollecting' },
        PROPOSAL_ISSUED: { target: 'awaiting_confirmation', actions: 'markAwaitingConfirmation' }
      }
    },
    collecting: {
      on: {
        TICK: { guard: 'isIdleExpired', target: 'archived', actions: 'markArchived' },
        DRAFT_UPDATED: { target: 'collecting', actions: 'markCollecting' },
        PROPOSAL_ISSUED: { target: 'awaiting_confirmation', actions: 'markAwaitingConfirmation' },
        OFF_TOPIC_TURN: { target: 'suspended', actions: 'markSuspended' },
        CONFIRMED: { target: 'idle', actions: 'markIdle' },
        DISMISSED: { target: 'idle', actions: 'markIdle' },
        DEMOTE: { target: 'archived', actions: 'markArchived' }
      }
    },
    awaiting_confirmation: {
      on: {
        TICK: { guard: 'isCardExpired', target: 'archived', actions: 'markArchived' },
        CARD_EXPIRED: { target: 'archived', actions: 'markArchived' },
        DRAFT_UPDATED: { target: 'collecting', actions: 'markCollecting' },
        PROPOSAL_ISSUED: { target: 'awaiting_confirmation', actions: 'markAwaitingConfirmation' },
        CONFIRMED: { target: 'idle', actions: 'markIdle' },
        DISMISSED: { target: 'idle', actions: 'markIdle' },
        DEMOTE: { target: 'archived', actions: 'markArchived' }
      }
    },
    suspended: {
      on: {
        TICK: { guard: 'isIdleExpired', target: 'archived', actions: 'markArchived' },
        OFF_TOPIC_TURN: [
          { guard: 'shouldArchiveFromSuspend', target: 'archived', actions: 'markArchived' },
          { target: 'suspended', actions: 'markSuspended' }
        ],
        DRAFT_UPDATED: { target: 'collecting', actions: 'markCollecting' },
        PROPOSAL_ISSUED: { target: 'awaiting_confirmation', actions: 'markAwaitingConfirmation' },
        RESUME: { target: 'collecting', actions: 'markCollecting' },
        CONFIRMED: { target: 'idle', actions: 'markIdle' },
        DISMISSED: { target: 'idle', actions: 'markIdle' },
        DEMOTE: { target: 'archived', actions: 'markArchived' }
      }
    },
    archived: {
      on: {
        DRAFT_UPDATED: { target: 'collecting', actions: 'markCollecting' },
        PROPOSAL_ISSUED: { target: 'awaiting_confirmation', actions: 'markAwaitingConfirmation' },
        RESTORE: { target: 'collecting', actions: 'markCollecting' },
        CLEAR: { target: 'idle', actions: 'markIdle' }
      }
    }
  }
});

function hasHotDraftData(session) {
  return Boolean(
    session?.taskDraft
    || session?.scheduleDraft
    || session?.draftDeviceId
    || (session?.draft && Object.keys(session.draft).length > 0)
    || session?.pending?.state === 'proposed'
  );
}

function buildArchivedDraftSummary(session, catalog) {
  const parts = [];
  const pending = session?.pending;
  const draft = session?.taskDraft;
  const deviceId = pending?.deviceId ?? draft?.slots?.target_device?.value?.id ?? session?.draftDeviceId ?? session?.deviceId;
  const deviceName = pending?.details?.device
    ?? draft?.slots?.target_device?.value?.name
    ?? catalog?.devices?.find(d => d.id === deviceId)?.name
    ?? deviceId;
  if (deviceName) parts.push(`设备：${deviceName}`);

  const detailPoints = Array.isArray(pending?.details?.points)
    ? pending.details.points.map(p => (typeof p === 'string' ? p : p?.name)).filter(Boolean)
    : [];
  const materializedIds = draft?.slots?.route?.value?.materialized_points ?? [];
  const draftPoints = materializedIds
    .map(id => catalog?.points?.find(p => (p.point_id ?? p.id) === id)?.name ?? id)
    .filter(Boolean);
  const points = detailPoints.length ? detailPoints : draftPoints;
  if (points.length) {
    const preview = points.length > 6 ? `${points.slice(0, 6).join('→')}等${points.length}个点位` : points.join('→');
    parts.push(`路线：${preview}`);
  }

  const detSlot = draft?.slots?.task_detections?.value;
  const detNames = [];
  const defs = catalog?.detectionCatalog ?? catalog?.detections ?? {};
  const labelOf = code => defs[code]?.name ?? code;
  if (detSlot) {
    for (const code of detSlot.point_detections ?? []) detNames.push(labelOf(code));
    for (const code of detSlot.global_detections ?? []) detNames.push(`${labelOf(code)}（全程）`);
    if (detSlot.mode === 'routine_only' && !detNames.length) detNames.push('仅常规巡检');
  } else if (Array.isArray(pending?.details?.globalDetectionLabels) && pending.details.globalDetectionLabels.length) {
    detNames.push(...pending.details.globalDetectionLabels);
  }
  if (detNames.length) parts.push(`检测：${[...new Set(detNames)].join(' + ')}`);

  const execAt = draft?.slots?.execute_at?.value ?? session?.draft?.startAt ?? session?.draft?.timing;
  if (execAt === 'immediate') parts.push('立即执行');
  else if (typeof execAt === 'string' && execAt) parts.push(`时间：${execAt}`);

  if (pending?.kind === 'schedule' || draft?.kind === 'schedule') parts.push('定时规则');
  if (pending?.kind === 'cancel') parts.push(`取消任务 ${pending.taskId ?? ''}`.trim());

  return parts.join(' | ') || '未完成的巡检任务草稿';
}

function bootstrapActor(session, now = Date.now()) {
  const persisted = session?.workingState;
  if (persisted && typeof persisted === 'object' && typeof persisted.value === 'string') {
    try {
      const actor = createActor(workingStateMachine, { snapshot: persisted });
      actor.start();
      return actor;
    } catch {
      // Fall through to infer state from legacy session fields
    }
  }
  const actor = createActor(workingStateMachine);
  actor.start();
  if (session?.pending?.state === 'proposed') {
    actor.send({
      type: 'PROPOSAL_ISSUED',
      draftId: session.pending.draftId ?? session.taskDraft?.draft_id ?? null,
      cardId: session.pending.id ?? null,
      cardExpiresAt: session.pending.expiresAt ?? null,
      now: session.pending.createdAt ?? now
    });
  } else if (hasHotDraftData(session)) {
    const inferredTs = Date.parse(session.taskDraft?.pending_change?.requested_at ?? '')
      || session.pending?.createdAt
      || now;
    actor.send({
      type: 'DRAFT_UPDATED',
      draftId: session.taskDraft?.draft_id ?? null,
      now: Number.isFinite(inferredTs) ? inferredTs : now
    });
  }
  return actor;
}

function persistActor(session, actor) {
  const snap = actor.getPersistedSnapshot();
  session.workingState = snap;
  return snap;
}

export function getWorkingStateView(session) {
  const snap = session?.workingState;
  if (snap && typeof snap === 'object' && typeof snap.value === 'string') {
    return {
      state: snap.value,
      suspendedTurns: snap.context?.suspendedTurns ?? 0,
      lastActivityAt: snap.context?.lastActivityAt ?? 0,
      lastDemoteReason: snap.context?.lastDemoteReason ?? null
    };
  }
  if (session?.pending?.state === 'proposed') {
    return { state: 'awaiting_confirmation', suspendedTurns: 0, lastActivityAt: session.pending.createdAt ?? 0, lastDemoteReason: null };
  }
  if (hasHotDraftData(session)) {
    return { state: 'collecting', suspendedTurns: 0, lastActivityAt: 0, lastDemoteReason: null };
  }
  return { state: 'idle', suspendedTurns: 0, lastActivityAt: 0, lastDemoteReason: null };
}

export function demoteWorkingDraftToMemory(session, catalog, { reason = 'expired', now = Date.now() } = {}) {
  const hadData = hasHotDraftData(session);
  let archivedRecord = null;
  if (hadData) {
    const cleanTaskDraft = session.taskDraft ? structuredClone(session.taskDraft) : null;
    if (cleanTaskDraft) {
      delete cleanTaskDraft.pending_change;
      if (cleanTaskDraft.status === 'awaiting_confirmation') cleanTaskDraft.status = 'ready';
    }
    archivedRecord = {
      id: session.taskDraft?.draft_id ?? session.pending?.id ?? randomUUID(),
      archivedAt: now,
      reason,
      kind: session.pending?.kind ?? session.taskDraft?.kind ?? 'submit',
      cardId: session.pending?.id ?? null,
      cardExpiredAt: Number.isFinite(session.pending?.expiresAt) ? session.pending.expiresAt : null,
      deviceId: session.pending?.deviceId ?? session.draftDeviceId ?? session.deviceId ?? null,
      deviceName: session.pending?.details?.device
        ?? session.taskDraft?.slots?.target_device?.value?.name
        ?? catalog?.devices?.find(d => d.id === (session.draftDeviceId ?? session.deviceId))?.name
        ?? null,
      summary: buildArchivedDraftSummary(session, catalog),
      snapshot: {
        taskDraft: cleanTaskDraft,
        draft: structuredClone(session.draft ?? {}),
        draftDeviceId: session.draftDeviceId ?? null,
        scheduleDraft: session.scheduleDraft ? structuredClone(session.scheduleDraft) : null,
        draftSources: structuredClone(session.draftSources ?? {})
      }
    };
    const existing = Array.isArray(session.archivedDrafts) ? session.archivedDrafts : [];
    const deduped = existing.filter(item => item && item.id !== archivedRecord.id);
    session.archivedDrafts = [archivedRecord, ...deduped].slice(0, MAX_ARCHIVED_DRAFTS);
  }

  session.taskDraft = null;
  session.draft = {};
  session.draftDeviceId = null;
  session.scheduleDraft = null;
  session.clarification = null;
  session.locationChoice = null;
  session.pendingRouteEdit = null;
  if (session.pending?.state === 'proposed') {
    session.pending = null;
  }
  return archivedRecord;
}

export function restoreLatestArchivedDraft(session, { now = Date.now() } = {}) {
  const list = Array.isArray(session?.archivedDrafts) ? session.archivedDrafts : [];
  const latest = list.find(entry => entry?.snapshot && (entry.snapshot.taskDraft || Object.keys(entry.snapshot.draft ?? {}).length > 0));
  if (!latest) return null;

  session.taskDraft = latest.snapshot.taskDraft ? structuredClone(latest.snapshot.taskDraft) : null;
  session.draft = structuredClone(latest.snapshot.draft ?? {});
  session.draftDeviceId = latest.snapshot.draftDeviceId ?? null;
  session.scheduleDraft = latest.snapshot.scheduleDraft ? structuredClone(latest.snapshot.scheduleDraft) : null;
  session.draftSources = structuredClone(latest.snapshot.draftSources ?? {});
  session.clarification = null;
  session.locationChoice = null;
  session.pendingRouteEdit = null;

  const actor = bootstrapActor(session, now);
  actor.send({ type: 'RESTORE', draftId: session.taskDraft?.draft_id ?? latest.id, now });
  if (actor.getSnapshot().value === 'idle') {
    actor.send({ type: 'DRAFT_UPDATED', draftId: session.taskDraft?.draft_id ?? latest.id, now });
  }
  persistActor(session, actor);
  actor.stop();
  return latest;
}

export function reconcileWorkingState(session, catalog, { now = Date.now(), idleTtlMs = WORKING_STATE_IDLE_TTL_MS } = {}) {
  if (!session || typeof session !== 'object') return { demoted: false, state: 'idle', archivedRecord: null };
  const actor = bootstrapActor(session, now);
  const beforeState = actor.getSnapshot().value;

  // Keep actor aligned if session.pending expired even when actor snapshot was in collecting/idle
  const expiredPending = session.pending?.state === 'proposed'
    && Number.isFinite(session.pending.expiresAt)
    && session.pending.expiresAt <= now;

  let demoteReason = null;
  if (expiredPending) {
    if (beforeState !== 'awaiting_confirmation') {
      actor.send({
        type: 'PROPOSAL_ISSUED',
        draftId: session.pending.draftId ?? session.taskDraft?.draft_id ?? null,
        cardId: session.pending.id ?? null,
        cardExpiresAt: session.pending.expiresAt,
        now: session.pending.createdAt ?? now
      });
    }
    actor.send({ type: 'CARD_EXPIRED', now, reason: 'card_expired' });
    demoteReason = 'card_expired';
  } else if (beforeState === 'awaiting_confirmation' || beforeState === 'collecting' || beforeState === 'suspended') {
    actor.send({
      type: 'TICK',
      now,
      idleTtlMs,
      reason: beforeState === 'awaiting_confirmation' ? 'card_expired' : 'idle_timeout'
    });
    if (actor.getSnapshot().value === 'archived' && beforeState !== 'archived') {
      demoteReason = actor.getSnapshot().context.lastDemoteReason ?? 'idle_timeout';
    }
  }

  const afterSnap = persistActor(session, actor);
  actor.stop();

  let archivedRecord = null;
  const demoted = Boolean(demoteReason) && hasHotDraftData(session);
  if (demoted) {
    archivedRecord = demoteWorkingDraftToMemory(session, catalog, { reason: demoteReason, now });
  }
  return { demoted, reason: demoteReason, state: afterSnap.value, archivedRecord };
}

export function recordOffTopicTurn(session, catalog, { now = Date.now() } = {}) {
  if (!session || !hasHotDraftData(session)) return { state: getWorkingStateView(session).state, demoted: false, archivedRecord: null };
  const actor = bootstrapActor(session, now);
  const before = actor.getSnapshot().value;
  actor.send({ type: 'OFF_TOPIC_TURN', now, reason: 'off_topic_demoted' });
  const afterSnap = persistActor(session, actor);
  actor.stop();

  let archivedRecord = null;
  const demoted = afterSnap.value === 'archived' && before !== 'archived';
  if (demoted) {
    archivedRecord = demoteWorkingDraftToMemory(session, catalog, { reason: 'off_topic_demoted', now });
  }
  return { state: afterSnap.value, demoted, archivedRecord };
}

export function syncWorkingState(session, eventType, payload = {}) {
  if (!session || typeof session !== 'object') return null;
  const now = Number.isFinite(payload.now) ? payload.now : Date.now();
  const actor = bootstrapActor(session, now);
  actor.send({ type: eventType, ...payload, now });
  const snap = persistActor(session, actor);
  actor.stop();
  return snap;
}

export function selectArchivedDraftsForContext(session, { text = '', now = Date.now(), maxCount = 2 } = {}) {
  const list = Array.isArray(session?.archivedDrafts) ? session.archivedDrafts : [];
  if (!list.length) return [];
  const trimmed = typeof text === 'string' ? text.trim() : '';
  const referencesPast = DRAFT_REFERENCE_PATTERNS.test(trimmed);
  const selected = [];
  for (const item of list) {
    if (!item || !item.summary) continue;
    const recentlyExpiredCard = item.reason === 'card_expired'
      && Number.isFinite(item.archivedAt)
      && (now - item.archivedAt) <= RECENT_EXPIRED_ARCHIVE_WINDOW_MS;
    if (recentlyExpiredCard || referencesPast) {
      selected.push({
        id: item.id,
        kind: item.kind,
        reason: item.reason,
        deviceName: item.deviceName ?? null,
        summary: item.summary,
        archivedAt: new Date(item.archivedAt).toISOString()
      });
    }
    if (selected.length >= maxCount) break;
  }
  return selected;
}

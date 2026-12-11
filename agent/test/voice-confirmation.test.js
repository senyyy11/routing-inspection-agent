import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgent } from '../agent/pipeline.js';
import { catalog } from '../backend/catalog.js';
import { createDeviceLock } from '../harness/device-lock.js';
import { createTurnOrchestrator } from '../harness/turn-orchestrator.js';
import { createLoopPlanner, buildPendingCardContext } from '../llm/chat-client.js';
import { assembleSystemPrompt } from '../llm/prompts/index.js';
import { validateOutput } from '../llm/output-validator.js';

function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}

function setupHarness({ interpret, deviceHandler, schedules, deviceLock = createDeviceLock(), onClaimConfirmation, loadCatalog, requestConfig } = {}) {
  const sessions = new Map();
  const messages = [];
  const requestStates = new Map();
  const deviceCalls = [];
  const queryLogs = [];
  const commitCalls = [];
  const stats = {
    beginTurnCalls: 0,
    claimConfirmationCalls: 0,
    runTurnCalls: 0
  };

  const save = async session => sessions.set(session.id, structuredClone(session));
  const store = {
    create: save,
    saveOperation: save,
    get: async id => (sessions.has(id) ? structuredClone(sessions.get(id)) : null),
    saveRequest: async (id, _requestId, record) => requestStates.set(id, structuredClone(record)),
    requestState: async id => requestStates.get(id) ?? null,
    history: async (id, limit = 80) =>
      messages.filter(m => m.chatId === id).slice(-limit).map(m => ({ ...m.body, id: m.id, role: m.role })),
    findTurn: async (id, turnId) =>
      messages.filter(m => m.chatId === id && m.turnId === turnId).map(m => structuredClone(m)),
    async beginTurn(id, text, turnId, action, uiScopeArea) {
      stats.beginTurnCalls++;
      if (turnId) {
        const existing = messages.filter(m => m.chatId === id && m.turnId === turnId);
        if (existing.some(m => m.role === 'user')) {
          return { existing: existing.map(m => structuredClone(m)) };
        }
      }
      const userMessageId = String(messages.length + 1);
      messages.push({
        id: userMessageId,
        chatId: id,
        role: 'user',
        turnId,
        body: { text, ...(action && { action }), ...(uiScopeArea && { ui_scope_area: uiScopeArea }) }
      });
      return { userMessageId };
    },
    async commitReply(session, body, turnId, _confirmationId, _replaceId, options = {}) {
      commitCalls.push({ chatId: session.id, turnId, options: structuredClone(options) });
      if (!options.readonly) await save(session);
      const id = String(messages.length + 1);
      messages.push({
        id,
        chatId: session.id,
        role: 'assistant',
        turnId,
        body: structuredClone(body)
      });
      return id;
    },
    async claimConfirmation(session, proposalId, apply, turn) {
      stats.claimConfirmationCalls++;
      if (onClaimConfirmation) await onClaimConfirmation();
      const current = sessions.get(session.id);
      const pending = current?.pending;
      if (!pending || pending.id !== proposalId || pending.state !== 'proposed' || pending.expiresAt <= Date.now()) {
        return false;
      }
      if (turn?.turnId) {
        const dup = messages.some(m => m.chatId === session.id && m.turnId === turn.turnId && m.role === 'user');
        if (dup) return false;
      }
      if (apply) await apply({ tx: true });
      await save(session);
      if (turn) {
        const userMessageId = String(messages.length + 1);
        messages.push({
          id: userMessageId,
          chatId: session.id,
          role: 'user',
          turnId: turn.turnId,
          body: {
            text: turn.text,
            ...(turn.action && { action: turn.action }),
            ...(turn.uiScopeArea && { ui_scope_area: turn.uiScopeArea })
          }
        });
        turn.userMessageId = userMessageId;
      }
      return true;
    },
    checkpointDispatch: async (_session, _command, _summary, id) => id,
    finishDispatch: async () => {},
    observeTask: async () => {}
  };

  const baseAgent = createAgent(
    catalog,
    interpret ?? (async () => ({ input: { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'default_route', route_id: 'default_1' }] }, detections: ['window'], timing: 'immediate' } })),
    schedules
  );

  const runTurn = async args => {
    stats.runTurnCalls++;
    return baseAgent(args);
  };

  const orchestrator = createTurnOrchestrator({
    store,
    catalog,
    loadCatalog,
    schedules,
    deviceLock,
    requestConfig,
    queryLog: event => queryLogs.push(event),
    runTurn,
    device: async (id, action, data) => {
      deviceCalls.push([id, action, data]);
      if (deviceHandler) return deviceHandler(id, action, data);
      if (action === 'device_status') return { state: 'idle' };
      if (action === 'cancel') return { status: 'canceled' };
      return { id: 'disp-1', taskId: 'task-100', status: 'accepted' };
    }
  });

  async function createChat(deviceId = 'dog-001') {
    const session = { id: crypto.randomUUID(), deviceId, phase: 'draft', draft: {} };
    await store.create(session);
    return session;
  }

  return {
    orchestrator,
    store,
    sessions,
    messages,
    deviceCalls,
    queryLogs,
    commitCalls,
    stats,
    deviceLock,
    createChat
  };
}

test('normal submit card voice confirm bypasses runTurn, uses confirmTurn inside claimConfirmation, and dispatches', async () => {
  const h = setupHarness();
  const chat = await h.createChat('dog-001');
  const drafted = await h.orchestrator.send(chat.id, { text: '按默认路线巡检' });
  const cardId = drafted.reply.card.id;
  assert.equal(drafted.session.pending.state, 'proposed');
  assert.equal(h.stats.runTurnCalls, 1);
  assert.equal(h.stats.beginTurnCalls, 1);

  const confirmed = await h.orchestrator.send(chat.id, {
    text: '确认下发。',
    client_request_id: 'voice-confirm-req-0001'
  });

  assert.equal(h.stats.runTurnCalls, 1, 'runTurn must not be called for matched voice confirm');
  assert.equal(h.stats.beginTurnCalls, 1, 'beginTurn must not run before claimConfirmation');
  assert.equal(h.stats.claimConfirmationCalls, 1);
  assert.equal(confirmed.session.pending, null);
  assert.equal(confirmed.reply.dispatch.taskId, 'task-100');

  const creates = h.deviceCalls.filter(([, action]) => action === 'create');
  assert.equal(creates.length, 1);
  assert.equal(creates[0][0], 'dog-001');

  const userMsg = h.messages.find(m => m.turnId === 'voice-confirm-req-0001' && m.role === 'user');
  assert.equal(userMsg.body.text, '确认下发。');
  assert.equal(userMsg.body.action, undefined);

  const lastLog = h.queryLogs.at(-1);
  assert.ok(lastLog.cardEvents.some(e => e.card_id === cardId && e.event === 'confirmed'));
});

test('mayPreempt: true card clarifies on vague confirm without modifying pending, then executes on explicit interrupt', async () => {
  const h = setupHarness({
    interpret: async () => ({
      input: { intent: 'create', mode: 'new', priority: 'high', route: { selectors: [{ mode: 'default_route', route_id: 'default_1' }] }, detections: ['window'], timing: 'immediate' }
    }),
    deviceHandler: (_id, action) => {
      if (action === 'device_status') return { state: 'busy', taskId: 'old-low-1', priority: 'low' };
      return { id: 'disp-2', taskId: 'task-high-2', status: 'accepted' };
    }
  });
  const chat = await h.createChat('dog-001');
  const drafted = await h.orchestrator.send(chat.id, { text: '高优先级走默认路线' });
  assert.equal(drafted.session.pending.mayPreempt, true);
  const originalPending = structuredClone(drafted.session.pending);
  const deviceCallsBefore = h.deviceCalls.length;

  // Step A: vague "确认" -> clarify_preempt readonly reply
  const clarified = await h.orchestrator.send(chat.id, {
    text: '确认',
    client_request_id: 'voice-clarify-req-0001'
  });
  assert.equal(h.stats.runTurnCalls, 1);
  assert.equal(h.stats.claimConfirmationCalls, 0);
  assert.equal(h.deviceCalls.length, deviceCallsBefore);
  assert.match(clarified.reply.text, /确认打断并下发/);
  assert.equal(h.commitCalls.at(-1).options.readonly, true);
  assert.equal(h.commitCalls.at(-1).options.supersededId, null);
  assert.deepEqual(clarified.session.pending, originalPending);

  // Step B: explicit "确认打断并下发！" -> executes cleanly
  const executed = await h.orchestrator.send(chat.id, {
    text: '确认打断并下发！',
    client_request_id: 'voice-interrupt-req-0002'
  });
  assert.equal(h.stats.runTurnCalls, 1);
  assert.equal(h.stats.claimConfirmationCalls, 1);
  assert.equal(executed.session.pending, null);
  assert.equal(executed.reply.dispatch.taskId, 'task-high-2');
  assert.equal(h.deviceCalls.filter(([, action]) => action === 'create').length, 1);
});

test('busy equal-priority card with interrupt option executes cancel then create on explicit interrupt command', async () => {
  let cancelSent = false;
  const h = setupHarness({
    deviceHandler: (_id, action) => {
      if (action === 'cancel') {
        cancelSent = true;
        return { status: 'canceled' };
      }
      if (action === 'device_status') {
        return cancelSent ? { state: 'idle' } : { state: 'busy', taskId: 'old-norm-1', priority: 'normal' };
      }
      return { id: 'disp-3', taskId: 'task-int-3', status: 'accepted' };
    }
  });
  const chat = await h.createChat('dog-001');
  const drafted = await h.orchestrator.send(chat.id, { text: '走默认路线' });
  assert.equal(drafted.session.pending.mayPreempt, undefined);
  assert.ok(drafted.session.pending.options.some(o => o.choice === 'interrupt'));

  const executed = await h.orchestrator.send(chat.id, { text: '确认打断并下发' });
  assert.equal(executed.session.pending, null);
  assert.equal(h.deviceCalls.filter(([, action]) => action === 'cancel').length, 1);
  assert.equal(h.deviceCalls.filter(([, action]) => action === 'create').length, 1);
});

test('client_request_id replay works identically for confirmed and clarify_preempt turns and rejects mismatched content', async () => {
  const h = setupHarness({
    interpret: async () => ({
      input: { intent: 'create', mode: 'new', priority: 'high', route: { selectors: [{ mode: 'default_route', route_id: 'default_1' }] }, detections: ['window'], timing: 'immediate' }
    }),
    deviceHandler: (_id, action) => {
      if (action === 'device_status') return { state: 'busy', taskId: 'old-low-1', priority: 'low' };
      return { id: 'disp-4', taskId: 'task-rep-4', status: 'accepted' };
    }
  });
  const chat = await h.createChat('dog-001');
  await h.orchestrator.send(chat.id, { text: '高优先级默认路线' });

  // clarify_preempt replay
  const clarifyId = 'replay-clarify-id-0001';
  const c1 = await h.orchestrator.send(chat.id, { text: '确认', client_request_id: clarifyId });
  const c2 = await h.orchestrator.send(chat.id, { text: '确认', client_request_id: clarifyId });
  assert.equal(c2.replayed, true);
  assert.deepEqual(c2.reply, c1.reply);
  assert.equal(c2.assistantMessageId, c1.assistantMessageId);
  assert.equal(h.stats.runTurnCalls, 1);
  assert.equal((await h.store.get(chat.id)).pending.state, 'proposed');

  // confirmed turn replay
  const confirmId = 'replay-confirm-id-0002';
  const r1 = await h.orchestrator.send(chat.id, { text: '确认打断并下发。', client_request_id: confirmId });
  const r2 = await h.orchestrator.send(chat.id, { text: '确认打断并下发。', client_request_id: confirmId });
  assert.equal(r2.replayed, true);
  assert.deepEqual(r2.reply, r1.reply);
  assert.equal(r2.assistantMessageId, r1.assistantMessageId);
  assert.equal(h.stats.claimConfirmationCalls, 1);
  assert.equal(h.deviceCalls.filter(([, action]) => action === 'create').length, 1);

  // mismatched payload with same client_request_id -> 409
  await assert.rejects(
    h.orchestrator.send(chat.id, { text: '取消本次下发', client_request_id: confirmId }),
    { status: 409 }
  );
});

test('deviceLock blocks voice submit/cancel with 409 and no orphan user message, while dismiss still succeeds', async () => {
  const h = setupHarness({
    interpret: async ({ text }) => ({
      input: text.includes('取消')
        ? { intent: 'cancel', target: 'current', targetTaskId: 'ext-locked-1' }
        : { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'default_route', route_id: 'default_1' }] }, detections: ['window'], timing: 'immediate' }
    }),
    deviceHandler: (_id, action) => {
      if (action === 'device_status') return { state: 'busy', taskId: 'ext-locked-1', priority: 'normal' };
      if (action === 'cancel') return { status: 'canceled' };
      return { id: 'disp-5', taskId: 'task-5', status: 'accepted' };
    }
  });
  const chat = await h.createChat('dog-001');
  await h.orchestrator.send(chat.id, { text: '走默认路线' });

  assert.equal(h.deviceLock.tryAcquire('dog-001'), true);
  const msgCountBefore = h.messages.length;
  await assert.rejects(
    h.orchestrator.send(chat.id, { text: '确认下发' }),
    { status: 409 }
  );
  assert.equal(h.messages.length, msgCountBefore, 'failed 409 must leave no orphan user message');
  assert.equal(h.stats.claimConfirmationCalls, 0);
  assert.equal((await h.store.get(chat.id)).pending.state, 'proposed');

  // Release lock -> voice confirm succeeds and releases lock in finally
  h.deviceLock.release('dog-001');
  const ok = await h.orchestrator.send(chat.id, { text: '确认下发' });
  assert.equal(ok.reply.dispatch.taskId, 'task-5');
  assert.equal(h.deviceLock.isLocked('dog-001'), false);

  // Cancel card blocked when device locked, dismissed even when locked
  await h.orchestrator.send(chat.id, { text: '取消 ext-locked-1' });
  assert.equal(h.deviceLock.tryAcquire('dog-001'), true);
  await assert.rejects(h.orchestrator.send(chat.id, { text: '确认取消' }), { status: 409 });
  const dismissed = await h.orchestrator.send(chat.id, { text: '取消本次下发' });
  assert.match(dismissed.reply.text, /已撤回/);
  h.deviceLock.release('dog-001');
});

test('confirmingChats prevents concurrent race between voice confirm and button confirm in both directions', async () => {
  let createGate = null;
  let claimGate = null;
  const h = setupHarness({
    onClaimConfirmation: async () => {
      if (claimGate) {
        claimGate.started.resolve();
        await claimGate.finish.promise;
      }
    },
    deviceHandler: async (_id, action) => {
      if (action === 'device_status') return { state: 'idle' };
      if (action === 'create' && createGate) {
        createGate.started.resolve();
        await createGate.finish.promise;
      }
      return { id: 'disp-6', taskId: 'task-6', status: 'accepted' };
    }
  });
  const chat = await h.createChat('dog-001');

  // Direction 1: voice confirm in-flight -> button confirm gets 409
  const draft1 = await h.orchestrator.send(chat.id, { text: '默认路线' });
  const card1 = draft1.reply.card;
  createGate = { started: deferred(), finish: deferred() };
  const inFlightVoice = h.orchestrator.send(chat.id, { text: '确认下发' });
  await createGate.started.promise;
  await assert.rejects(
    h.orchestrator.send(chat.id, {
      action: { type: 'confirm', id: card1.id, choice: 'submit', draft_id: card1.draft_id, draft_version: card1.draft_version }
    }),
    { status: 409 }
  );
  createGate.finish.resolve();
  await inFlightVoice;
  createGate = null;

  // Direction 2: button confirm in-flight (before claim commits) -> voice confirm gets 409
  const draft2 = await h.orchestrator.send(chat.id, { text: '默认路线' });
  const card2 = draft2.reply.card;
  claimGate = { started: deferred(), finish: deferred() };
  const inFlightButton = h.orchestrator.send(chat.id, {
    action: { type: 'confirm', id: card2.id, choice: 'submit', draft_id: card2.draft_id, draft_version: card2.draft_version }
  });
  await claimGate.started.promise;
  await assert.rejects(
    h.orchestrator.send(chat.id, { text: '确认下发' }),
    { status: 409 }
  );
  claimGate.finish.resolve();
  await inFlightButton;
  claimGate = null;

  // Confirming lock is released cleanly afterwards
  const draft3 = await h.orchestrator.send(chat.id, { text: '默认路线' });
  const ok3 = await h.orchestrator.send(chat.id, { text: '确认下发' });
  assert.equal(ok3.session.pending, null);
  assert.ok(draft3.reply.card.id);
});

test('expired confirmation card and parameter-edit utterances fall through to runTurn', async t => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  let turnIndex = 0;
  const h = setupHarness({
    interpret: async () => {
      turnIndex++;
      if (turnIndex === 1) {
        return { input: { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'explicit', points: ['巡检点001-落叶'] }] }, detections: ['leaves'], timing: 'immediate' } };
      }
      if (turnIndex === 2) {
        return { input: { intent: 'create', mode: 'update', route: { selectors: [{ mode: 'explicit', points: ['巡检点001-落叶', '巡检点002-落叶'] }] }, detections: ['leaves'], timing: 'immediate' } };
      }
      return { input: { intent: 'chat' }, reply: '已收到，卡片已过期。' };
    }
  });
  const chat = await h.createChat('dog-001');
  const first = await h.orchestrator.send(chat.id, { text: '去巡检点001-落叶查落叶' });
  const firstCardId = first.reply.card.id;

  // Non-whitelist parameter edit falls through to runTurn
  const edited = await h.orchestrator.send(chat.id, { text: '把第二站加上巡检点002-落叶' });
  assert.equal(h.stats.runTurnCalls, 2);
  assert.equal(h.deviceCalls.filter(([, a]) => a === 'create').length, 0);
  assert.notEqual(edited.reply.card.id, firstCardId);
  assert.equal(edited.session.pending.id, edited.reply.card.id);
  assert.equal(h.commitCalls.at(-1).options.supersededId, null);

  // Advance clock past 90s expiry -> "确认下发" falls through to runTurn
  now += 91_000;
  const expiredTurn = await h.orchestrator.send(chat.id, { text: '确认下发' });
  assert.equal(h.stats.runTurnCalls, 3);
  assert.equal(h.stats.claimConfirmationCalls, 0);
  assert.equal(h.deviceCalls.filter(([, a]) => a === 'create').length, 0);
  assert.equal(expiredTurn.reply.text, '已收到，卡片已过期。');
});

test('cancel, schedule, dismiss, and unavailable refresh flows execute identically to card buttons', async () => {
  let devStatus = { state: 'busy', taskId: 'ext-1', priority: 'normal' };
  let scheduleRecheckCalls = 0;
  let scheduleActivateCalls = 0;
  const schedules = {
    enabled: true,
    siteTimeZone: 'Asia/Shanghai',
    async propose(draft) {
      return {
        config: { params: draft.params },
        details: { device: '一号狗', route: ['巡检点001-落叶'] },
        deviceId: draft.deviceId
      };
    },
    recheck(schedule) {
      scheduleRecheckCalls++;
      return { schedule };
    },
    async activate() {
      scheduleActivateCalls++;
    }
  };

  let mode = 'cancel';
  const h = setupHarness({
    schedules,
    interpret: async () => {
      if (mode === 'cancel') return { input: { intent: 'cancel', target: 'current', targetTaskId: 'ext-1' } };
      if (mode === 'schedule') {
        return {
          input: {
            intent: 'create_schedule',
            mode: 'new',
            route: { selectors: [{ mode: 'explicit', points: ['巡检点001-落叶'] }] },
            detections: ['leaves'],
            recurrence: { cron: '0 8 * * *', timeZone: 'Asia/Shanghai', startsOn: '2099-01-01', endsOn: null }
          }
        };
      }
      return { input: { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'default_route', route_id: 'default_1' }] }, detections: ['window'], timing: 'immediate' } };
    },
    deviceHandler: (_id, action) => {
      if (action === 'device_status') return devStatus;
      if (action === 'cancel') return { status: 'canceled' };
      return { id: 'disp-7', taskId: 'task-7', status: 'accepted' };
    }
  });

  const chat = await h.createChat('dog-001');

  // 1. Cancel card
  await h.orchestrator.send(chat.id, { text: '取消 ext-1' });
  const canceled = await h.orchestrator.send(chat.id, { text: '确认取消' });
  assert.equal(canceled.session.pending, null);
  assert.deepEqual(h.deviceCalls.at(-1), ['dog-001', 'cancel', { taskId: 'ext-1' }]);

  // 2. Schedule card
  mode = 'schedule';
  await h.orchestrator.send(chat.id, { text: '每天八点巡检巡检点001-落叶' });
  const scheduled = await h.orchestrator.send(chat.id, { text: '确认规则' });
  assert.equal(scheduleRecheckCalls, 1);
  assert.equal(scheduleActivateCalls, 1);
  assert.equal(scheduled.session.pending, null);
  assert.equal(scheduled.session.scheduleDraft, null);

  // 3. Unavailable submit card -> refresh
  mode = 'submit';
  devStatus = { state: 'unavailable' };
  const unavail = await h.orchestrator.send(chat.id, { text: '默认路线' });
  const groupId = unavail.reply.card.groupId;
  devStatus = { state: 'idle' };
  const refreshed = await h.orchestrator.send(chat.id, { text: '重新检查' });
  assert.equal(refreshed.session.pending.state, 'proposed');
  assert.equal(refreshed.session.pending.groupId, groupId);
  assert.equal(refreshed.session.pending.device_state_at_confirm.state, 'idle');
  assert.equal(h.deviceCalls.filter(([, a]) => a === 'create').length, 0);

  // 4. Dismiss submit card
  const dismissed = await h.orchestrator.send(chat.id, { text: '取消本次下发' });
  assert.equal(dismissed.session.pending, null);
  assert.equal(dismissed.session.taskDraft, null);
  assert.match(dismissed.reply.text, /已撤回/);
  assert.equal(h.deviceCalls.filter(([, a]) => a === 'create').length, 0);
});

test('queued voice confirmation cancelled via cancelRequest does not claim or dispatch to device', async () => {
  const blocker = { started: deferred(), finish: deferred() };
  const h = setupHarness({
    requestConfig: { concurrency: 1, timeoutMs: 5000 },
    interpret: async ({ text }) => {
      if (text === '阻塞请求') {
        blocker.started.resolve();
        await blocker.finish.promise;
        return { input: { intent: 'chat' }, reply: '完成阻塞。' };
      }
      return { input: { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'default_route', route_id: 'default_1' }] }, detections: ['window'], timing: 'immediate' } };
    }
  });

  const chatA = await h.createChat('dog-001');
  const chatB = await h.createChat('dog-001');
  const drafted = await h.orchestrator.send(chatB.id, { text: '按默认路线巡检' });
  const cardId = drafted.reply.card.id;
  assert.equal(drafted.session.pending.state, 'proposed');

  const blockingTurn = h.orchestrator.send(chatA.id, { text: '阻塞请求', client_request_id: 'blocking-turn-req-0001' });
  await blocker.started.promise;

  const queuedConfirm = h.orchestrator.send(chatB.id, {
    text: '确认下发',
    client_request_id: 'voice-queued-cancel-01'
  });
  await delay(0);
  assert.equal((await h.store.requestState(chatB.id)).state, 'queued');

  const cancelResult = await h.orchestrator.cancelRequest(chatB.id, 'voice-queued-cancel-01');
  assert.equal(cancelResult.cancelled, true);

  const cancelledTurn = await queuedConfirm;
  assert.equal(cancelledTurn.reply.requestCancelled, true);
  assert.equal(cancelledTurn.reply.requestFailed, false);
  assert.equal((await h.store.requestState(chatB.id)).state, 'cancelled');
  assert.equal(h.deviceCalls.filter(([, a]) => a === 'create').length, 0);
  assert.equal(h.stats.claimConfirmationCalls, 0);
  assert.equal(h.commitCalls.at(-1).options.readonly, true);
  assert.equal(cancelledTurn.session.pending.state, 'proposed');
  assert.equal(cancelledTurn.session.pending.id, cardId);
  assert.equal(h.deviceLock.isLocked('dog-001'), false);

  blocker.finish.resolve();
  await blockingTurn;

  // Card remains valid and can still be confirmed afterwards
  const confirmedAfter = await h.orchestrator.send(chatB.id, {
    text: '确认下发',
    client_request_id: 'voice-confirm-after-01'
  });
  assert.equal(h.stats.claimConfirmationCalls, 1);
  assert.equal(h.deviceCalls.filter(([, a]) => a === 'create').length, 1);
  assert.equal(confirmedAfter.session.pending, null);
});

test('voice confirmation cancelled while loadCatalog is pending aborts cleanly before claimConfirmation and releases locks', async () => {
  let catalogGate = null;
  const h = setupHarness({
    loadCatalog: async () => {
      if (catalogGate) {
        catalogGate.started.resolve();
        await catalogGate.finish.promise;
      }
      return catalog;
    }
  });

  const chat = await h.createChat('dog-001');
  const drafted = await h.orchestrator.send(chat.id, { text: '按默认路线巡检' });
  const cardId = drafted.reply.card.id;
  assert.equal(drafted.session.pending.state, 'proposed');

  catalogGate = { started: deferred(), finish: deferred() };
  const pendingConfirm = h.orchestrator.send(chat.id, {
    text: '确认下发',
    client_request_id: 'voice-catalog-cancel-01'
  });
  await catalogGate.started.promise;

  const cancelResult = await h.orchestrator.cancelRequest(chat.id, 'voice-catalog-cancel-01');
  assert.equal(cancelResult.cancelled, true);

  catalogGate.finish.resolve();
  const cancelledTurn = await pendingConfirm;
  catalogGate = null;

  assert.equal(cancelledTurn.reply.requestCancelled, true);
  assert.equal(cancelledTurn.reply.requestFailed, false);
  assert.equal((await h.store.requestState(chat.id)).state, 'cancelled');
  assert.equal(h.deviceCalls.filter(([, a]) => a === 'create').length, 0);
  assert.equal(h.stats.claimConfirmationCalls, 0);
  assert.equal(h.commitCalls.at(-1).options.readonly, true);
  assert.equal(cancelledTurn.session.pending.state, 'proposed');
  assert.equal(cancelledTurn.session.pending.id, cardId);
  assert.equal(h.deviceLock.isLocked('dog-001'), false);

  // Confirming again afterwards succeeds (confirmingChats and deviceLock were both released)
  const confirmedAfter = await h.orchestrator.send(chat.id, {
    text: '确认下发',
    client_request_id: 'voice-catalog-after-02'
  });
  assert.equal(h.stats.claimConfirmationCalls, 1);
  assert.equal(h.deviceCalls.filter(([, a]) => a === 'create').length, 1);
  assert.equal(confirmedAfter.session.pending, null);
});

test('LLM confirm_card dispatches natural-language confirmation (e.g. "可以，下发吧" / "确认本次下发。") through harness guards without duplicate user message', async () => {
  const seenSessions = [];
  const h = setupHarness({
    interpret: async ({ text, session }) => {
      seenSessions.push({ text, pending: structuredClone(session.pending) });
      if (text.includes('可以，下发吧') || text.includes('确认本次下发')) {
        return { input: { intent: 'confirm_card', choice: 'submit', card_id: session.pending?.id } };
      }
      return {
        input: {
          intent: 'create',
          mode: 'new',
          route: { selectors: [{ mode: 'default_route', route_id: 'default_1' }] },
          detections: ['window'],
          timing: 'immediate'
        }
      };
    }
  });
  const chat = await h.createChat('dog-001');
  const drafted = await h.orchestrator.send(chat.id, { text: '按默认路线巡检' });
  const cardId = drafted.reply.card.id;
  assert.equal(drafted.session.pending.expiresAt - drafted.session.pending.createdAt, 90_000);

  // Natural language confirmation not in local fast-path -> routed to LLM -> executed by harness
  const confirmed = await h.orchestrator.send(chat.id, {
    text: '可以，下发吧',
    client_request_id: 'llm-confirm-req-0001'
  });

  assert.equal(h.stats.runTurnCalls, 2);
  assert.equal(h.stats.claimConfirmationCalls, 1);
  assert.equal(confirmed.session.pending, null);
  assert.equal(confirmed.reply.dispatch.taskId, 'task-100');
  assert.equal(confirmed.reply.debug.intent, 'confirm_card');
  assert.equal(confirmed.reply.debug.source, 'model');
  assert.equal(h.deviceCalls.filter(([, action]) => action === 'create').length, 1);
  assert.equal(seenSessions[1].pending?.id, cardId);

  // Ensure exactly one user message and one assistant message for this turnId
  const turnMsgs = h.messages.filter(m => m.turnId === 'llm-confirm-req-0001');
  assert.equal(turnMsgs.filter(m => m.role === 'user').length, 1);
  assert.equal(turnMsgs.filter(m => m.role === 'assistant').length, 1);
  assert.ok(h.queryLogs.at(-1).cardEvents.some(e => e.card_id === cardId && e.event === 'confirmed'));

  // Replay with same client_request_id returns exact cached reply without duplicate dispatch
  const replayed = await h.orchestrator.send(chat.id, {
    text: '可以，下发吧',
    client_request_id: 'llm-confirm-req-0001'
  });
  assert.equal(replayed.replayed, true);
  assert.equal(h.stats.claimConfirmationCalls, 1);
  assert.equal(h.deviceCalls.filter(([, action]) => action === 'create').length, 1);
});

test('LLM confirm_card enforces mayPreempt safety in harness even if model returns submit, and allows explicit interrupt', async () => {
  const h = setupHarness({
    interpret: async ({ text, session }) => {
      if (text === '可以，下发吧') {
        // Even if model mistakenly outputs submit on mayPreempt card, harness blocks it!
        return { input: { intent: 'confirm_card', choice: 'submit', card_id: session.pending?.id } };
      }
      if (text === '先停掉当前任务，马上执行这个') {
        return { input: { intent: 'confirm_card', choice: 'interrupt', card_id: session.pending?.id } };
      }
      return {
        input: {
          intent: 'create',
          mode: 'new',
          priority: 'high',
          route: { selectors: [{ mode: 'default_route', route_id: 'default_1' }] },
          detections: ['window'],
          timing: 'immediate'
        }
      };
    },
    deviceHandler: (_id, action) => {
      if (action === 'device_status') return { state: 'busy', taskId: 'old-low-1', priority: 'low' };
      return { id: 'disp-high', taskId: 'task-high-99', status: 'accepted' };
    }
  });

  const chat = await h.createChat('dog-001');
  const drafted = await h.orchestrator.send(chat.id, { text: '高优先级走默认路线' });
  assert.equal(drafted.session.pending.mayPreempt, true);
  const originalPending = structuredClone(drafted.session.pending);

  // Vague natural confirm -> harness forces clarify_preempt, preserves pending card
  const clarified = await h.orchestrator.send(chat.id, { text: '可以，下发吧' });
  assert.match(clarified.reply.text, /确认打断并下发/);
  assert.equal(clarified.reply.debug.intent, 'clarify_preempt');
  assert.equal(h.stats.claimConfirmationCalls, 0);
  assert.deepEqual(clarified.session.pending, originalPending);

  // Explicit natural interrupt -> harness remaps interrupt->submit for mayPreempt card and dispatches
  const executed = await h.orchestrator.send(chat.id, { text: '先停掉当前任务，马上执行这个' });
  assert.equal(h.stats.claimConfirmationCalls, 1);
  assert.equal(executed.session.pending, null);
  assert.equal(executed.reply.dispatch.taskId, 'task-high-99');
});

test('LLM confirm_card handles schedule, cancel, dismiss, unavailable refresh, expiry during LLM call, and concurrent button claim cleanly', async t => {
  let now = 5_000_000;
  t.mock.method(Date, 'now', () => now);
  let devStatus = { state: 'busy', taskId: 'ext-llm-1', priority: 'normal' };
  let scheduleActivations = 0;
  let llmGate = null;

  const schedules = {
    enabled: true,
    siteTimeZone: 'Asia/Shanghai',
    async propose(draft) {
      return {
        config: { params: draft.params },
        details: { device: '一号狗', route: ['巡检点001-落叶'] },
        deviceId: draft.deviceId
      };
    },
    recheck(schedule) { return { schedule }; },
    async activate() { scheduleActivations++; }
  };

  let nextIntent = null;
  const h = setupHarness({
    schedules,
    interpret: async ({ session }) => {
      if (llmGate) {
        llmGate.started.resolve();
        await llmGate.finish.promise;
      }
      return typeof nextIntent === 'function' ? nextIntent(session) : nextIntent;
    },
    deviceHandler: (_id, action) => {
      if (action === 'device_status') return devStatus;
      if (action === 'cancel') return { status: 'canceled' };
      return { id: 'disp-llm', taskId: 'task-llm-1', status: 'accepted' };
    }
  });

  const chat = await h.createChat('dog-001');

  // 1. Cancel card confirmed naturally
  nextIntent = { input: { intent: 'cancel', target: 'current', targetTaskId: 'ext-llm-1' } };
  await h.orchestrator.send(chat.id, { text: '取消 ext-llm-1' });
  nextIntent = s => ({ input: { intent: 'confirm_card', choice: 'cancel', card_id: s.pending?.id } });
  const canceled = await h.orchestrator.send(chat.id, { text: '是的，把这个任务停掉吧' });
  assert.equal(canceled.session.pending, null);
  assert.deepEqual(h.deviceCalls.at(-1), ['dog-001', 'cancel', { taskId: 'ext-llm-1' }]);

  // 2. Schedule card activated naturally
  nextIntent = {
    input: {
      intent: 'create_schedule',
      mode: 'new',
      route: { selectors: [{ mode: 'explicit', points: ['巡检点001-落叶'] }] },
      detections: ['leaves'],
      recurrence: { cron: '0 8 * * *', timeZone: 'Asia/Shanghai', startsOn: '2099-01-01', endsOn: null }
    }
  };
  await h.orchestrator.send(chat.id, { text: '每天八点去巡检点001-落叶查落叶' });
  nextIntent = s => ({ input: { intent: 'confirm_card', choice: 'activate_schedule', card_id: s.pending?.id } });
  const scheduled = await h.orchestrator.send(chat.id, { text: '没问题，就按这个定时执行' });
  assert.equal(scheduleActivations, 1);
  assert.equal(scheduled.session.pending, null);

  // 3. Unavailable submit card refreshed naturally, then dismissed naturally
  devStatus = { state: 'unavailable' };
  nextIntent = {
    input: { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'default_route', route_id: 'default_1' }] }, detections: ['window'], timing: 'immediate' }
  };
  await h.orchestrator.send(chat.id, { text: '默认路线巡检' });
  devStatus = { state: 'idle' };
  nextIntent = s => ({ input: { intent: 'confirm_card', choice: 'refresh', card_id: s.pending?.id } });
  const refreshed = await h.orchestrator.send(chat.id, { text: '帮我再查一次机器狗状态' });
  assert.equal(refreshed.session.pending.device_state_at_confirm.state, 'idle');

  nextIntent = s => ({ input: { intent: 'confirm_card', choice: 'dismiss', card_id: s.pending?.id } });
  const dismissed = await h.orchestrator.send(chat.id, { text: '算了今天先不派了' });
  assert.equal(dismissed.session.pending, null);
  assert.match(dismissed.reply.text, /已撤回/);

  // 4. Card expires during LLM call -> friendly readonly reply, no dispatch, no orphan user message
  nextIntent = {
    input: { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'default_route', route_id: 'default_1' }] }, detections: ['window'], timing: 'immediate' }
  };
  const expDraft = await h.orchestrator.send(chat.id, { text: '默认路线巡检' });
  const expCardId = expDraft.reply.card.id;
  llmGate = { started: deferred(), finish: deferred() };
  nextIntent = () => ({ input: { intent: 'confirm_card', choice: 'submit', card_id: expCardId } });
  const inflightExpire = h.orchestrator.send(chat.id, { text: '确认本次下发。', client_request_id: 'llm-expire-req-0001' });
  await llmGate.started.promise;
  now += 95_000;
  llmGate.finish.resolve();
  llmGate = null;
  const expiredRes = await inflightExpire;
  assert.match(expiredRes.reply.text, /过期/);
  assert.equal(h.deviceCalls.filter(([, a]) => a === 'create').length, 0);
  const expMsgs = h.messages.filter(m => m.turnId === 'llm-expire-req-0001');
  assert.equal(expMsgs.length, 2, 'must commit both user and assistant messages cleanly');

  // 5. Concurrent button confirm finishes while LLM confirm is in flight -> zero duplicate dispatch, clean readonly reply
  nextIntent = {
    input: { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'default_route', route_id: 'default_1' }] }, detections: ['window'], timing: 'immediate' }
  };
  const raceDraft = await h.orchestrator.send(chat.id, { text: '默认路线巡检' });
  const raceCard = raceDraft.reply.card;
  llmGate = { started: deferred(), finish: deferred() };
  nextIntent = () => ({ input: { intent: 'confirm_card', choice: 'submit', card_id: raceCard.id } });
  const inflightLlm = h.orchestrator.send(chat.id, { text: '可以，下发吧', client_request_id: 'llm-race-req-0001' });
  await llmGate.started.promise;
  // User clicks button while LLM is thinking
  const btnRes = await h.orchestrator.send(chat.id, {
    action: { type: 'confirm', id: raceCard.id, choice: 'submit', draft_id: raceCard.draft_id, draft_version: raceCard.draft_version }
  });
  assert.equal(btnRes.reply.dispatch.taskId, 'task-llm-1');
  llmGate.finish.resolve();
  llmGate = null;
  const raceLlmRes = await inflightLlm;
  assert.match(raceLlmRes.reply.text, /已失效|已处理/);
  assert.equal(h.deviceCalls.filter(([, a]) => a === 'create').length, 1, 'must never double dispatch');
});

test('validateOutput, assembleSystemPrompt, buildPendingCardContext, and createLoopPlanner validate confirm_card with retry', async () => {
  const now = Date.now();
  // 1. Static validator accepts valid confirm_card and rejects invalid choice / extra fields
  assert.deepEqual(
    validateOutput({ intent: 'confirm_card', choice: 'submit', card_id: 'card-1' }),
    { intent: 'confirm_card', choice: 'submit', card_id: 'card-1' }
  );
  assert.throws(() => validateOutput({ intent: 'confirm_card', choice: 'hack' }), /MODEL_CONFIRM_CARD|choice/);
  assert.throws(() => validateOutput({ intent: 'confirm_card', choice: 'submit', extra: 1 }), /confirm_card/);

  // 2. buildPendingCardContext computes exact allowedChoices
  const preemptPending = {
    id: 'card-p1', kind: 'submit', state: 'proposed', deviceId: 'dog-001',
    mayPreempt: true, options: [{ choice: 'submit' }], expiresAt: now + 90_000,
    details: { device: '一号狗' }, device_state_at_confirm: { state: 'busy' }
  };
  const preemptCtx = buildPendingCardContext(preemptPending, now);
  assert.deepEqual(preemptCtx.allowedChoices, ['interrupt', 'clarify_preempt', 'dismiss']);

  // 3. assembleSystemPrompt includes pending_card rules only when card is active & unexpired
  const noCardPrompt = assembleSystemPrompt({ session: {} });
  assert.equal(noCardPrompt.sections.includes('pending_card'), false);
  const expiredCardPrompt = assembleSystemPrompt({ session: { pending: { ...preemptPending, expiresAt: now - 1 } } });
  assert.equal(expiredCardPrompt.sections.includes('pending_card'), false);
  const activeCardPrompt = assembleSystemPrompt({ session: { pending: preemptPending } });
  assert.equal(activeCardPrompt.sections.includes('pending_card'), true);
  assert.match(activeCardPrompt.text, /待确认卡片决策规则/);

  // 4. createLoopPlanner injects pendingCard and auto-retries invalid choice on mayPreempt card
  const requests = [];
  let attempt = 0;
  const planner = createLoopPlanner(
    { model: { baseUrl: 'https://mock.llm', name: 'test-model', apiKey: 'k' } },
    {
      fetch: async (_url, opts) => {
        attempt++;
        const body = JSON.parse(opts.body);
        requests.push(body);
        const content = attempt === 1
          ? JSON.stringify({ intent: 'confirm_card', choice: 'submit', card_id: 'card-p1' })
          : JSON.stringify({ intent: 'confirm_card', choice: 'clarify_preempt', card_id: 'card-p1' });
        return {
          ok: true,
          json: async () => ({ choices: [{ message: { content }, finish_reason: 'stop' }], model: 'test-model' })
        };
      }
    }
  );
  const planned = await planner({
    text: '可以，下发吧',
    session: { id: 'chat-1', deviceId: 'dog-001', pending: preemptPending }
  });
  assert.equal(attempt, 2, 'should auto-retry when submit is returned for mayPreempt card');
  assert.equal(planned.action, 'intent');
  assert.deepEqual(planned.parsed, { intent: 'confirm_card', choice: 'clarify_preempt', card_id: 'card-p1' });
  const ctxPayload = JSON.parse(requests[0].messages[1].content);
  assert.equal(ctxPayload.pendingCard.id, 'card-p1');
  assert.deepEqual(ctxPayload.pendingCard.allowedChoices, ['interrupt', 'clarify_preempt', 'dismiss']);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgent } from '../agent/pipeline.js';
import { catalog } from '../backend/catalog.js';
import { createDeviceLock } from '../harness/device-lock.js';
import { createTurnOrchestrator } from '../harness/turn-orchestrator.js';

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
        return { input: { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'explicit', points: ['东门'] }] }, detections: ['leaves'], timing: 'immediate' } };
      }
      if (turnIndex === 2) {
        return { input: { intent: 'create', mode: 'update', route: { selectors: [{ mode: 'explicit', points: ['东门', '北门'] }] }, detections: ['leaves'], timing: 'immediate' } };
      }
      return { input: { intent: 'chat' }, reply: '已收到，卡片已过期。' };
    }
  });
  const chat = await h.createChat('dog-001');
  const first = await h.orchestrator.send(chat.id, { text: '去东门查落叶' });
  const firstCardId = first.reply.card.id;

  // Non-whitelist parameter edit falls through to runTurn
  const edited = await h.orchestrator.send(chat.id, { text: '把第二站换成北门' });
  assert.equal(h.stats.runTurnCalls, 2);
  assert.equal(h.deviceCalls.filter(([, a]) => a === 'create').length, 0);
  assert.notEqual(edited.reply.card.id, firstCardId);
  assert.equal(edited.session.pending.id, edited.reply.card.id);
  assert.equal(h.commitCalls.at(-1).options.supersededId, null);

  // Advance clock past 60s expiry -> "确认下发" falls through to runTurn
  now += 61_000;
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
        details: { device: '一号狗', route: ['咖啡厅'] },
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
            route: { selectors: [{ mode: 'explicit', points: ['咖啡厅'] }] },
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
  await h.orchestrator.send(chat.id, { text: '每天八点巡检咖啡店' });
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

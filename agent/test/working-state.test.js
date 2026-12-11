import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgent } from '../agent/pipeline.js';
import {
  MAX_SUSPENDED_TURNS,
  WORKING_STATE_IDLE_TTL_MS,
  getWorkingStateView,
  reconcileWorkingState,
  recordOffTopicTurn,
  restoreLatestArchivedDraft,
  selectArchivedDraftsForContext,
  syncWorkingState
} from '../agent/memory/working-state.js';
import { createContextAssembler } from '../agent/memory/context-assembler.js';
import { catalog } from '../backend/catalog.js';
import { createTurnOrchestrator } from '../harness/turn-orchestrator.js';
import { validateOutput } from '../llm/output-validator.js';

function createMemoryHarness({ interpret, deviceHandler } = {}) {
  const sessions = new Map();
  const messages = [];
  const memoryChunks = [];
  const save = async session => sessions.set(session.id, structuredClone(session));
  const store = {
    create: save,
    saveOperation: save,
    get: async id => (sessions.has(id) ? structuredClone(sessions.get(id)) : null),
    saveRequest: async () => {},
    requestState: async () => null,
    history: async (id, limit = 80) =>
      messages.filter(m => m.chatId === id).slice(-limit).map(m => ({ ...m.body, id: m.id, role: m.role })),
    findTurn: async (id, turnId) =>
      messages.filter(m => m.chatId === id && m.turnId === turnId).map(m => structuredClone(m)),
    async beginTurn(id, text, turnId, action, uiScopeArea) {
      const userMessageId = String(messages.length + 1);
      messages.push({ id: userMessageId, chatId: id, role: 'user', turnId, body: { text, ...(action && { action }), ...(uiScopeArea && { ui_scope_area: uiScopeArea }) } });
      return { userMessageId };
    },
    async commitReply(session, body, turnId, _confirmationId, _replaceId, options = {}) {
      if (!options.readonly) await save(session);
      const id = String(messages.length + 1);
      messages.push({ id, chatId: session.id, role: 'assistant', turnId, body: structuredClone(body) });
      return id;
    },
    async claimConfirmation(session, proposalId, apply, turn) {
      const current = sessions.get(session.id);
      const pending = current?.pending;
      if (!pending || pending.id !== proposalId || pending.state !== 'proposed' || pending.expiresAt <= Date.now()) {
        return false;
      }
      if (apply) await apply({ tx: true });
      await save(session);
      if (turn) {
        const userMessageId = String(messages.length + 1);
        messages.push({ id: userMessageId, chatId: session.id, role: 'user', turnId: turn.turnId, body: { text: turn.text } });
        turn.userMessageId = userMessageId;
      }
      return true;
    },
    checkpointDispatch: async (_s, _c, _sum, id) => id,
    finishDispatch: async () => {},
    observeTask: async () => {}
  };
  const memoryStore = {
    getChatMemory: async () => null,
    listTaskMemories: async () => [],
    appendMemoryChunk: async (chatId, chunk) => memoryChunks.push({ chatId, ...chunk })
  };
  const contextAssembler = createContextAssembler({ memoryStore });
  const runTurn = createAgent(catalog, interpret);
  const orchestrator = createTurnOrchestrator({
    store,
    catalog,
    runTurn,
    memoryStore,
    contextAssembler,
    queryLog: () => {},
    device: async (id, action, data) => {
      if (deviceHandler) return deviceHandler(id, action, data);
      if (action === 'device_status') return { state: 'idle' };
      return { id: 'disp-1', taskId: 'task-1', status: 'accepted' };
    }
  });
  async function createChat(deviceId = 'dog-001') {
    const session = { id: crypto.randomUUID(), deviceId, phase: 'draft', draft: {} };
    await store.create(session);
    return session;
  }
  return { orchestrator, store, sessions, messages, memoryChunks, createChat };
}

test('xstate working-state auto-demotes expired confirmation card to archival memory so voice test never triggers stale task card', async t => {
  let now = 2_000_000;
  t.mock.method(Date, 'now', () => now);
  const observedContexts = [];

  const h = createMemoryHarness({
    interpret: async req => {
      observedContexts.push({
        text: req.text,
        taskDraft: req.session.taskDraft,
        pending: req.session.pending,
        workingState: getWorkingStateView(req.session),
        archivedDrafts: req.archivedDrafts ?? []
      });
      if (req.text === '让一号狗去默认区域1查窗户和落叶') {
        return {
          input: {
            intent: 'create',
            mode: 'new',
            route: { selectors: [{ mode: 'all', filters: { area: ['默认区域1'] } }] },
            detections: ['window', 'leaves'],
            timing: 'immediate'
          }
        };
      }
      if (req.text === '确认下发。') {
        return { input: { intent: 'chat' }, reply: '刚才的确认卡片已过期，如需继续请点击核对草稿重新生成。' };
      }
      return { input: { intent: 'chat' }, reply: '你好，语音播报测试正常！' };
    }
  });

  const chat = await h.createChat('dog-001');

  // 1. Create task draft -> issues 90s confirmation card -> XState enters awaiting_confirmation
  const drafted = await h.orchestrator.send(chat.id, { text: '让一号狗去默认区域1查窗户和落叶' });
  assert.ok(drafted.reply.card);
  assert.equal(getWorkingStateView(drafted.session).state, 'awaiting_confirmation');

  // 2. Card expires (> 90s)
  now += 95_000;

  // 3. User says "确认下发。" -> XState auto-demotes expired card & draft into archivedDrafts before runTurn
  const afterExpire = await h.orchestrator.send(chat.id, { text: '确认下发。' });
  assert.equal(afterExpire.reply.card, undefined);
  assert.match(afterExpire.reply.text, /已过期/);
  assert.equal(afterExpire.session.taskDraft, null);
  assert.equal(afterExpire.session.pending, null);
  assert.equal(getWorkingStateView(afterExpire.session).state, 'archived');
  assert.equal(afterExpire.session.archivedDrafts.length, 1);
  assert.equal(afterExpire.session.archivedDrafts[0].reason, 'card_expired');
  assert.match(afterExpire.session.archivedDrafts[0].summary, /巡检点001-窗户/);
  // LLM saw clean taskDraft=null and gated read-only archivedDrafts
  assert.equal(observedContexts[1].taskDraft, null);
  assert.equal(observedContexts[1].archivedDrafts.length, 1);
  assert.equal(observedContexts[1].archivedDrafts[0].reason, 'card_expired');

  // 4. User says "你好，进行语音播报测试。" in the SAME chat -> clean chat reply, ZERO task card
  const voiceTest = await h.orchestrator.send(chat.id, { text: '你好，进行语音播报测试。' });
  assert.equal(voiceTest.reply.card, undefined);
  assert.equal(voiceTest.reply.text, '你好，语音播报测试正常！');
  assert.equal(voiceTest.session.taskDraft, null);
  assert.equal(observedContexts[2].taskDraft, null);

  // 5. Clicking "核对草稿" (review_draft) restores the archived draft and issues a fresh 90s confirmation card
  const restored = await h.orchestrator.send(chat.id, { action: { type: 'review_draft' } });
  assert.ok(restored.reply.card);
  assert.equal(getWorkingStateView(restored.session).state, 'awaiting_confirmation');
  assert.equal(restored.reply.card.expiresAt, now + 90_000);
  await h.orchestrator.drain();
  assert.ok(h.memoryChunks.some(c => c.source === 'draft_archive'));
});

test('xstate working-state suspends on off-topic digression chat and auto-archives after MAX_SUSPENDED_TURNS or idle TTL', async t => {
  let now = 3_000_000;
  t.mock.method(Date, 'now', () => now);
  assert.deepEqual(validateOutput({ intent: 'chat', digression: true }), { intent: 'chat', digression: true });

  const h = createMemoryHarness({
    interpret: async req => {
      if (req.text === '去默认区域1巡检') {
        return {
          input: {
            intent: 'create',
            mode: 'new',
            route: { selectors: [{ mode: 'all', filters: { area: ['默认区域1'] } }] }
          }
        };
      }
      if (req.text.includes('语音播报测试') || req.text.includes('天气')) {
        return { input: { intent: 'chat', digression: true }, reply: `收到：${req.text}` };
      }
      return { input: { intent: 'chat' }, reply: '你好' };
    }
  });

  const chat = await h.createChat('dog-001');

  // Start collecting draft (missing task_detections)
  const step1 = await h.orchestrator.send(chat.id, { text: '去默认区域1巡检' });
  assert.equal(step1.session.taskDraft.status, 'collecting');
  assert.equal(getWorkingStateView(step1.session).state, 'collecting');

  // 1st off-topic digression -> suspended (replies normally, does NOT hijack into draftPrompt, preserves draft)
  const dig1 = await h.orchestrator.send(chat.id, { text: '你好，进行语音播报测试。' });
  assert.equal(dig1.reply.text, '收到：你好，进行语音播报测试。');
  assert.equal(dig1.reply.card, undefined);
  assert.equal(getWorkingStateView(dig1.session).state, 'suspended');
  assert.equal(getWorkingStateView(dig1.session).suspendedTurns, 1);
  assert.ok(dig1.session.taskDraft);

  // 2nd consecutive off-topic digression -> reaches MAX_SUSPENDED_TURNS (2) -> auto-demoted to archived!
  assert.equal(MAX_SUSPENDED_TURNS, 2);
  const dig2 = await h.orchestrator.send(chat.id, { text: '今天天气怎么样？' });
  assert.equal(dig2.reply.text, '收到：今天天气怎么样？');
  assert.equal(getWorkingStateView(dig2.session).state, 'archived');
  assert.equal(dig2.session.taskDraft, null);
  assert.equal(dig2.session.archivedDrafts.length, 1);
  assert.equal(dig2.session.archivedDrafts[0].reason, 'off_topic_demoted');

  // Verify idle TTL demotion directly on collecting state
  const idleSession = {
    id: 'idle-test',
    deviceId: 'dog-001',
    taskDraft: { draft_id: 'd-idle', status: 'collecting', slots: { target_device: { state: 'filled', value: { id: 'dog-001', name: '一号狗' } }, route: { state: 'empty' }, task_detections: { state: 'empty' } } },
    draft: { timing: 'immediate' }
  };
  syncWorkingState(idleSession, 'DRAFT_UPDATED', { draftId: 'd-idle', now });
  assert.equal(getWorkingStateView(idleSession).state, 'collecting');

  // Within TTL -> remains collecting
  const stillHot = reconcileWorkingState(idleSession, catalog, { now: now + WORKING_STATE_IDLE_TTL_MS - 1000 });
  assert.equal(stillHot.demoted, false);
  assert.equal(stillHot.state, 'collecting');

  // Past 5-minute idle TTL -> demotes to archived
  const timedOut = reconcileWorkingState(idleSession, catalog, { now: now + WORKING_STATE_IDLE_TTL_MS + 1000 });
  assert.equal(timedOut.demoted, true);
  assert.equal(timedOut.reason, 'idle_timeout');
  assert.equal(timedOut.state, 'archived');
  assert.equal(idleSession.taskDraft, null);
  assert.equal(idleSession.archivedDrafts.length, 1);

  // Context gating: unrelated greeting after idle_timeout does NOT inject archivedDrafts; referencing "刚才草稿" DOES
  assert.equal(selectArchivedDraftsForContext(idleSession, { text: '你好', now: now + WORKING_STATE_IDLE_TTL_MS + 2000 }).length, 0);
  assert.equal(selectArchivedDraftsForContext(idleSession, { text: '刚才那个草稿是什么', now: now + WORKING_STATE_IDLE_TTL_MS + 2000 }).length, 1);

  // Restore recovers snapshot cleanly
  const recovered = restoreLatestArchivedDraft(idleSession, { now: now + WORKING_STATE_IDLE_TTL_MS + 3000 });
  assert.ok(recovered);
  assert.equal(idleSession.taskDraft.draft_id, 'd-idle');
  assert.equal(getWorkingStateView(idleSession).state, 'collecting');

  // recordOffTopicTurn smoke check on already-idle session is safe no-op
  const noop = recordOffTopicTurn({ id: 'empty' }, catalog, { now });
  assert.equal(noop.demoted, false);
});

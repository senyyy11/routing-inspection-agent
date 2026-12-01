import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'esbuild';
import { parseEvents } from '../ui/stream.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const agentRoot = resolve(testDir, '..');

async function loadJsxModule(relativePath) {
  const entryPath = resolve(agentRoot, relativePath);
  const result = await build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: 'esm',
    jsx: 'automatic',
    plugins: [{
      name: 'resolve-bare-react-to-file-url',
      setup(buildApi) {
        buildApi.onResolve({ filter: /^react(\/.*)?$/ }, args => ({
          path: import.meta.resolve(args.path),
          external: true
        }));
      }
    }]
  });
  const code = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  return import(dataUrl);
}

const thinkingMod = await loadJsxModule('ui/thinking-panel.jsx');
const messageMod = await loadJsxModule('ui/message.jsx');

const {
  ThinkingPanel,
  THINKING_KIND_LABELS,
  computeThinkingStats,
  summarizeThinking,
  createThinkingPanelState,
  transitionThinkingPanelState,
  upsertThinkingStep,
  applyAssistantStreamEvent,
  finalizeAssistantReply
} = thinkingMod;
const { Message } = messageMod;

test('ThinkingPanel summary stats and Chinese summary line match step kinds and elapsed time', () => {
  const steps = [
    { id: 's1', kind: 'recall', title: '意图语义召回', detail: '命中设备状态查询样例', elapsedMs: 180 },
    { id: 's2', kind: 'recall', title: '点位语义匹配', detail: '候选：咖啡店', elapsedMs: 360 },
    { id: 's3', kind: 'tool', title: '查询设备状态', detail: '读取一号机器狗实时状态', elapsedMs: 1800 }
  ];

  const stats = computeThinkingStats(steps);
  assert.equal(stats.totalSteps, 3);
  assert.equal(stats.recallCount, 2);
  assert.equal(stats.toolCount, 1);
  assert.equal(stats.deviceQueryCount, 1);
  assert.equal(stats.otherToolCount, 0);
  assert.equal(stats.elapsedMs, 1800);

  assert.equal(
    summarizeThinking(steps, { streaming: false }),
    '已思考 3 步 · 语义匹配 2 项 · 查询 1 次设备 · 用时 1.8 秒'
  );
  assert.equal(
    summarizeThinking(steps, { streaming: true }),
    '正在思考 · 已进行 3 步'
  );
  assert.equal(
    summarizeThinking([], { streaming: true, thinkingText: '先确认目标设备…' }),
    '正在思考…'
  );
  assert.equal(
    summarizeThinking([], { streaming: false, thinkingText: '已完成推理' }),
    '已完成思考'
  );
  assert.equal(summarizeThinking([], { streaming: false, thinkingText: '' }), '');

  const mixedTools = [
    { id: 't1', kind: 'tool', title: '回查历史记录', detail: '检索前序对话', elapsedMs: 95 },
    { id: 't2', kind: 'observe', title: '汇总结果', detail: '发现 1 条记录', elapsedMs: 95 }
  ];
  assert.equal(
    summarizeThinking(mixedTools, { streaming: false }),
    '已思考 2 步 · 调用 1 次工具 · 用时 95 毫秒'
  );
});

test('ThinkingPanel state transitions auto-expand on streaming, auto-collapse on done, and honor manual toggle', () => {
  // Streaming starts expanded by default
  let state = createThinkingPanelState(true);
  assert.equal(state.expanded, true);

  // User manually collapses mid-stream; further streaming updates do not override user
  state = transitionThinkingPanelState(state, { streaming: true, toggle: true });
  assert.equal(state.expanded, false);
  const unchanged = transitionThinkingPanelState(state, { streaming: true });
  assert.equal(unchanged, state);
  assert.equal(unchanged.expanded, false);

  // User re-expands mid-stream, then streaming finishes -> auto-collapses
  state = transitionThinkingPanelState(state, { streaming: true, toggle: true });
  assert.equal(state.expanded, true);
  state = transitionThinkingPanelState(state, { streaming: false });
  assert.equal(state.expanded, false);

  // User clicks after completion to review, then collapses again
  state = transitionThinkingPanelState(state, { streaming: false, toggle: true });
  assert.equal(state.expanded, true);
  state = transitionThinkingPanelState(state, { streaming: false, toggle: true });
  assert.equal(state.expanded, false);

  // History / refresh / archive starts collapsed by default and can be toggled
  let persisted = createThinkingPanelState(false);
  assert.equal(persisted.expanded, false);
  persisted = transitionThinkingPanelState(persisted, { streaming: false, toggle: true });
  assert.equal(persisted.expanded, true);
});

test('ThinkingPanel renders empty when no steps/text, expanded while streaming, and collapsed for persisted history', () => {
  // Empty guard: zero placeholder DOM
  const emptyHtml = renderToStaticMarkup(createElement(ThinkingPanel, { steps: [], thinkingText: '', streaming: false }));
  assert.equal(emptyHtml, '');
  const emptyStreamingHtml = renderToStaticMarkup(createElement(ThinkingPanel, { steps: [], thinkingText: '   ', streaming: true }));
  assert.equal(emptyStreamingHtml, '');

  const steps = [
    { id: 'step-1', kind: 'recall', title: '语义匹配', detail: '命中巡检查询意图', elapsedMs: 220 },
    { id: 'step-2', kind: 'plan', title: '制定查询计划', detail: '先查设备快照再汇总', elapsedMs: 540 },
    { id: 'step-3', kind: 'tool', title: '查询设备状态', detail: '获取一号机器狗电量与任务', elapsedMs: 1200 },
    { id: 'step-4', kind: 'observe', title: '观察设备回执', detail: '在线空闲，电量 86%', elapsedMs: 1500 }
  ];

  // Streaming: default expanded, shows all 4 kind labels, details, and reasoning text
  const streamingHtml = renderToStaticMarkup(createElement(ThinkingPanel, {
    steps,
    thinkingText: '用户想先了解设备当前状态。',
    streaming: true
  }));
  assert.match(streamingHtml, /data-thinking-state="expanded"/);
  assert.match(streamingHtml, /aria-expanded="true"/);
  assert.match(streamingHtml, /正在思考 · 已进行 4 步/);
  for (const label of Object.values(THINKING_KIND_LABELS)) {
    assert.ok(streamingHtml.includes(label), `expected kind label ${label}`);
  }
  assert.ok(streamingHtml.includes('获取一号机器狗电量与任务'));
  assert.ok(streamingHtml.includes('用户想先了解设备当前状态。'));
  assert.ok(streamingHtml.includes('1.5s'));

  // Persisted history / refresh / archive: default collapsed to one-line summary
  const collapsedHtml = renderToStaticMarkup(createElement(ThinkingPanel, {
    steps,
    streaming: false
  }));
  assert.match(collapsedHtml, /data-thinking-state="collapsed"/);
  assert.match(collapsedHtml, /aria-expanded="false"/);
  assert.ok(collapsedHtml.includes('已思考 4 步 · 语义匹配 1 项 · 查询 1 次设备 · 用时 1.5 秒'));
  assert.ok(!collapsedHtml.includes('获取一号机器狗电量与任务'), 'collapsed panel must hide step details');

  // Expanded persisted history view
  const expandedPersistedHtml = renderToStaticMarkup(createElement(ThinkingPanel, {
    steps,
    streaming: false,
    defaultExpanded: true
  }));
  assert.match(expandedPersistedHtml, /data-thinking-state="expanded"/);
  assert.ok(expandedPersistedHtml.includes('在线空闲，电量 86%'));
});

test('Message mounts ThinkingPanel above assistant text and keeps debug info completely separate', () => {
  const baseProps = {
    pendingId: null,
    locationChoiceId: null,
    pendingRouteEditId: null,
    taskDraft: null,
    conversationDeviceId: 'dog-001',
    interpretationId: null,
    fallback: null,
    disabled: false,
    confirmationDisabled: false,
    archived: false,
    taskById: new Map(),
    taskByDeviceId: new Map(),
    onChoice: () => {},
    onAction: () => {},
    onScope: () => {}
  };

  // Assistant with persisted thinkingSteps, debug=false -> panel renders above text, no debug bar
  const assistantMessage = {
    id: '42',
    role: 'assistant',
    text: '一号机器狗当前空闲，电量 86%。',
    thinkingSteps: [
      { id: 'r1', kind: 'recall', title: '语义召回', detail: '命中设备状态查询', elapsedMs: 120 },
      { id: 't1', kind: 'tool', title: '查询设备状态', detail: '读取一号机器狗', elapsedMs: 900 }
    ],
    debug: { intent: 'query', source: 'model', fallback_reason: null, retried: false, model_id: 'gpt-test' }
  };

  const htmlNoDebug = renderToStaticMarkup(createElement(Message, { ...baseProps, message: assistantMessage, debug: false }));
  const panelIdx = htmlNoDebug.indexOf('class="thinking-panel');
  const textIdx = htmlNoDebug.indexOf('class="message-text"');
  assert.ok(panelIdx > 0 && textIdx > panelIdx, 'ThinkingPanel must render above .message-text');
  assert.ok(!htmlNoDebug.includes('message-debug'), 'debug bar must stay hidden when debug=false');
  assert.match(htmlNoDebug, /data-thinking-state="collapsed"/);

  // Assistant with debug=true -> both ThinkingPanel and message-debug coexist independently
  const htmlWithDebug = renderToStaticMarkup(createElement(Message, { ...baseProps, message: assistantMessage, debug: true }));
  assert.ok(htmlWithDebug.includes('class="thinking-panel'));
  assert.ok(htmlWithDebug.includes('class="message-debug"'));
  assert.ok(htmlWithDebug.includes('gpt-test'));

  // Archived message still renders persisted ThinkingPanel collapsed
  const archivedHtml = renderToStaticMarkup(createElement(Message, { ...baseProps, message: assistantMessage, archived: true, debug: false }));
  assert.ok(archivedHtml.includes('class="thinking-panel'));
  assert.match(archivedHtml, /data-thinking-state="collapsed"/);

  // Assistant without thinkingSteps renders zero thinking-panel markup even when debug=true
  const plainAssistant = { id: '43', role: 'assistant', text: '收到。', debug: { intent: 'chat', source: 'model' } };
  const plainHtml = renderToStaticMarkup(createElement(Message, { ...baseProps, message: plainAssistant, debug: true }));
  assert.ok(!plainHtml.includes('thinking-panel'));
  assert.ok(plainHtml.includes('class="message-debug"'));

  // User message never renders ThinkingPanel
  const userHtml = renderToStaticMarkup(createElement(Message, {
    ...baseProps,
    message: { id: '41', role: 'user', text: '查看状态', thinkingSteps: assistantMessage.thinkingSteps },
    debug: true
  }));
  assert.ok(!userHtml.includes('thinking-panel'));
});

test('SSE new events (thinking_step, thinking_delta, answer_delta) and legacy events (stage, delta) work seamlessly without duplicate text', async () => {
  const frames = [
    'event: stage\ndata: {"text":"正在分析意图"}\n\n',
    'event: thinking_step\ndata: {"id":"s1","kind":"recall","title":"语义匹配","detail":"召回 2 条候选","elapsedMs":150}\n\n',
    'event: thinking_step\ndata: {"id":"s2","kind":"tool","title":"查询设备状态","detail":"请求中…","elapsedMs":400}\n\n',
    'event: thinking_step\ndata: {"id":"s2","kind":"tool","title":"查询设备状态","detail":"已完成查询","elapsedMs":1100}\n\n',
    'event: thinking_delta\ndata: {"text":"设备在线，"}\n\n',
    'event: thinking_delta\ndata: {"text":"电量充足。"}\n\n',
    'event: answer_delta\ndata: {"text":"一号机器狗"}\n\n',
    'event: answer_delta\ndata: {"text":"当前空闲。"}\n\n',
    // Simulate a stray legacy delta after answer_delta: must NOT duplicate text
    'event: delta\ndata: {"text":"一号机器狗当前空闲。"}\n\n',
    // Unknown future event: must be ignored gracefully
    'event: future_event\ndata: {"foo":"bar"}\n\n',
    'event: done\ndata: {"assistantMessageId":"102","userMessageId":"101","session":{"id":"c1"},"reply":{"text":"一号机器狗当前空闲。","thinkingSteps":[{"id":"s1","kind":"recall","title":"语义匹配","detail":"召回 2 条候选","elapsedMs":150},{"id":"s2","kind":"tool","title":"查询设备状态","detail":"已完成查询","elapsedMs":1100}]}}\n\n'
  ].join('');

  const bytes = new TextEncoder().encode(frames);
  const body = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 17) {
        controller.enqueue(bytes.slice(i, i + 17));
      }
      controller.close();
    }
  });

  let item = { clientKey: 'req-1', role: 'assistant', text: '', streaming: true };
  const streamState = { hasAnswerDelta: false };
  let scrollTriggers = 0;

  for await (const { type, data } of parseEvents(body)) {
    if (type === 'done') {
      item = finalizeAssistantReply(item, data, 'req-1');
    } else {
      const next = applyAssistantStreamEvent(item, type, data, streamState);
      item = next.item;
      if (next.hasAnswerDelta) streamState.hasAnswerDelta = true;
      if (next.scroll) scrollTriggers++;
    }
  }

  assert.equal(streamState.hasAnswerDelta, true);
  assert.ok(scrollTriggers >= 5, 'thinking and answer deltas should trigger scroll follow');
  assert.equal(item.id, '102');
  assert.equal(item.clientKey, 'req-1');
  assert.equal(item.streaming, false);
  assert.equal(item.text, '一号机器狗当前空闲。');
  assert.equal(item.thinkingText, '设备在线，电量充足。');
  assert.equal(item.thinkingSteps.length, 2);
  assert.equal(item.thinkingSteps[1].detail, '已完成查询');
  assert.equal(item.thinkingSteps[1].elapsedMs, 1100);

  // Verify upsertThinkingStep updates by id in place
  const updated = upsertThinkingStep(item.thinkingSteps, { id: 's1', kind: 'recall', title: '语义匹配', detail: '更新后的详情', elapsedMs: 180 });
  assert.equal(updated.length, 2);
  assert.equal(updated[0].detail, '更新后的详情');
  assert.equal(updated[0].elapsedMs, 180);

  // Verify legacy stream (stage + model_reply + delta + done) remains 100% compatible
  let legacy = { clientKey: 'req-2', role: 'assistant', text: '', streaming: true };
  const legacyState = { hasAnswerDelta: false };
  legacy = applyAssistantStreamEvent(legacy, 'stage', { text: '正在处理' }, legacyState).item;
  legacy = applyAssistantStreamEvent(legacy, 'model_reply', {}, legacyState).item;
  legacy = applyAssistantStreamEvent(legacy, 'delta', { text: '好的，' }, legacyState).item;
  legacy = applyAssistantStreamEvent(legacy, 'delta', { text: '马上查。' }, legacyState).item;
  assert.equal(legacy.stage, '正在处理');
  assert.equal(legacy.kind, 'chat');
  assert.equal(legacy.text, '好的，马上查。');

  const legacyDone = finalizeAssistantReply(legacy, {
    assistantMessageId: '202',
    reply: { text: '好的，马上查。', kind: 'chat' }
  }, 'req-2');
  assert.equal(legacyDone.streaming, false);
  assert.equal(legacyDone.thinkingSteps, undefined);
  assert.equal(legacyDone.text, '好的，马上查。');
});

test('esbuild bundles agent/ui/chat.jsx cleanly and UI layer has zero forbidden imports', async () => {
  const entry = resolve(agentRoot, 'ui/chat.jsx');
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    jsx: 'automatic',
    minify: true
  });

  assert.equal(result.errors.length, 0);
  assert.equal(result.warnings.length, 0);
  const output = result.outputFiles[0].text;
  assert.ok(output.length > 1000, 'compiled chat bundle should be non-empty');
  assert.ok(output.includes('thinking-panel'), 'bundle should include ThinkingPanel markup');
  assert.ok(output.includes('thinking_step'), 'bundle should include thinking_step SSE handler');
  assert.ok(output.includes('thinking_delta'), 'bundle should include thinking_delta SSE handler');
  assert.ok(output.includes('answer_delta'), 'bundle should include answer_delta SSE handler');

  // Verify none of the touched UI files import backend/, harness/, or infra packages
  for (const rel of ['ui/thinking-panel.jsx', 'ui/message.jsx', 'ui/chat.jsx']) {
    const src = readFileSync(resolve(agentRoot, rel), 'utf8');
    assert.doesNotMatch(src, /from\s+['"][^'"]*(?:backend|harness)\//, `${rel} must not import backend/ or harness/`);
    assert.doesNotMatch(src, /from\s+['"](?:pg|pg-boss|mqtt|aedes|node:http|esbuild)['"]/, `${rel} must not import infra packages`);
  }
});

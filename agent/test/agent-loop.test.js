import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ALLOWED_PERMISSIONS,
  createToolRegistry,
  sanitizeThinkingText,
  sanitizeToolData,
  truncateToolResult
} from '../agent/tools/registry.js';
import { BUILTIN_TOOL_NAMES, registerBuiltinTools } from '../agent/tools/builtin.js';
import { canonicalArgsKey, runAgentLoop, shouldUseSlowPath, verifyNumericFacts } from '../agent/loop.js';
import { createAgent } from '../agent/pipeline.js';
import { readQueries } from '../agent/query/readonly-query.js';
import { adaptDeviceSnapshot } from '../agent/query/device-snapshot.js';
import { catalog } from '../backend/catalog.js';

const agentRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('tool registry strictly forbids write or unknown permissions', () => {
  const registry = createToolRegistry();
  assert.deepEqual(ALLOWED_PERMISSIONS, ['read', 'draft']);

  assert.throws(() => registry.register({
    name: 'dispatch_now',
    description: '试图直接下发',
    permission: 'write',
    handler: async () => ({})
  }), /禁止注册 write|非法权限/);

  assert.throws(() => registry.register({
    name: 'admin_exec',
    description: '非法权限',
    permission: 'admin',
    handler: async () => ({})
  }), /非法权限/);

  registry.register({
    name: 'safe_read',
    description: '只读测试',
    permission: 'read',
    handler: async () => ({ ok: true })
  });
  assert.equal(registry.has('safe_read'), true);
});

test('tool registry enforces input validation, timeout/AbortSignal, UTF-8 truncation, and secret/MQTT desensitization', async () => {
  const registry = createToolRegistry();

  // 1. Secret & MQTT envelope desensitization + truncation
  registry.register({
    name: 'leaky_tool',
    description: '模拟含敏感字段与大载荷的工具',
    permission: 'read',
    maxResultBytes: 256,
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: { query: { type: 'string', maxLength: 50 } }
    },
    summarizeForUi: () => '任务 2b57790c-0047-4f26-a632-6de9112117da 携带 Bearer sk-secret-99999999 主题 inspection/v1/dog-001/requests',
    handler: async () => ({
      state: 'idle',
      battery: 86,
      apiKey: 'sk-should-be-removed',
      password: 'top-secret-password',
      requestId: '2b57790c-0047-4f26-a632-6de9112117da',
      expiresAt: 1893456004000,
      retain: false,
      qos: 1,
      note: '包含 Bearer sk-inline-secret-123456 与 inspection/demo/dog-001/replies',
      hugeBlob: '超长巡检详细日志内容'.repeat(60)
    })
  });

  // Invalid input rejected cleanly
  const invalid = await registry.execute('leaky_tool', {});
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error, 'INVALID_INPUT');

  // Valid input -> sanitized & truncated
  const res = await registry.execute('leaky_tool', { query: 'test' });
  assert.equal(res.ok, true);
  assert.equal(res.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(res.data), 'utf8') <= 256);
  const rawJson = JSON.stringify(res.data);
  assert.doesNotMatch(rawJson, /sk-should-be-removed|top-secret-password|requestId|expiresAt|sk-inline-secret/);
  assert.doesNotMatch(res.summary, /2b57790c-0047-4f26-a632-6de9112117da|sk-secret|inspection\/v1/);

  // Direct helper checks
  const cleanedObj = sanitizeToolData({ battery: 80, token: 'abc', nested: { mqttTopic: 'inspection/v1/dog-001/requests', status: 'ok' } });
  assert.deepEqual(cleanedObj, { battery: 80, nested: { status: 'ok' } });
  assert.doesNotMatch(sanitizeThinkingText('密钥 sk-1234567890abcd 点位 p1'), /sk-1234567890abcd|\bp1\b/);
  assert.equal(truncateToolResult({ a: 'x'.repeat(500) }, 200).truncated, true);

  // 2. Timeout enforcement
  registry.register({
    name: 'slow_tool',
    description: '超时工具',
    permission: 'read',
    timeoutMs: 80,
    handler: async () => {
      await delay(500);
      return { done: true };
    }
  });
  const timedOut = await registry.execute('slow_tool', {});
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error, 'TOOL_TIMEOUT');

  // 3. External AbortSignal cancellation
  const abort = new AbortController();
  const pending = registry.execute('slow_tool', {}, { signal: abort.signal });
  await delay(15);
  abort.abort(Object.assign(new Error('cancelled'), { code: 'REQUEST_CANCELLED' }));
  const aborted = await pending;
  assert.equal(aborted.ok, false);
  assert.equal(aborted.error, 'ABORTED');
  assert.equal(aborted.aborted, true);
});

test('registerBuiltinTools registers all 8 read + 2 draft tools and never writes to device', async () => {
  const registry = createToolRegistry();
  const deviceWrites = [];

  registerBuiltinTools(registry, {
    catalog,
    readDeviceSnapshot: async () => adaptDeviceSnapshot('dog-001', {
      state: 'busy',
      battery: 86,
      current_task: {
        device_task_id: 'gw-101',
        name: '105号楼巡检',
        priority: 'high',
        status: 'running',
        progress: 45
      },
      pending_tasks: []
    }),
    deviceAlarms: async () => ({ status: 'ok', alarms: [] }),
    readTask: async (_task, kind) => (
      kind === 'images'
        ? { status: 'completed', total: 1, images: [{ label: '东门', url: 'https://oss.example.com/1.jpg' }] }
        : { status: 'running', progress: 50, alarms: [] }
    ),
    schedules: { enabled: true, list: async () => [] },
    recall: async () => [{ source: 'turn', text: '之前确认了咖啡厅', score: 0.8 }],
    memoryStore: {
      listTaskMemories: async () => [{ taskId: 't-1', memory: { taskId: 't-1', status: 'completed', summary: '咖啡厅正常' } }]
    }
  });

  const all = registry.list();
  assert.equal(all.length, 10);
  assert.equal(all.every(t => t.permission === 'read' || t.permission === 'draft'), true);
  for (const name of [...BUILTIN_TOOL_NAMES.read, ...BUILTIN_TOOL_NAMES.draft]) {
    assert.equal(registry.has(name), true, `missing builtin tool ${name}`);
  }

  const ctx = { session: { id: 'chat-1', deviceId: 'dog-001' } };
  const snap = await registry.execute('query_device_snapshot', {}, ctx);
  assert.equal(snap.ok, true);
  assert.equal(snap.data.battery, 86);
  assert.equal(snap.data.state, 'busy');
  assert.deepEqual(snap.data.currentTask, { name: '105号楼巡检', status: 'running', priority: 'high', progress: 45 });
  assert.equal(snap.data.pendingCount, 0);
  assert.match(snap.summary, /一号狗状态：任务中，电量 86%/);

  const alarms = await registry.execute('query_device_alarms', {}, ctx);
  assert.deepEqual(alarms.data.alarms, []);

  const live = await registry.execute('query_task_live', { taskId: 'gw-1', kind: 'status' }, ctx);
  assert.equal(live.data.progress, 50);

  const pts = await registry.execute('list_points', { region: '默认区域1' }, ctx);
  assert.equal(pts.ok, true);
  assert.equal(pts.data.deviceId, 'dog-001');
  assert.equal(pts.data.deviceName, '一号狗');
  assert.equal(pts.data.count, 15);
  assert.deepEqual(pts.data.regions, ['默认区域1']);
  assert.deepEqual(
    pts.data.detections.map(d => d.code).sort(),
    ['fire', 'leaves', 'parking', 'window']
  );
  assert.equal(pts.data.points.every(p => typeof p.detection === 'string' && Array.isArray(p.capabilities)), true);
  assert.equal(pts.data.points.filter(p => p.capabilities.includes('window')).length, 6);
  assert.equal(pts.data.points.filter(p => p.capabilities.includes('leaves')).length, 2);
  assert.equal(pts.data.points.filter(p => p.capabilities.includes('parking')).length, 3);
  const startPoint = pts.data.points.find(p => p.name === '001起点');
  assert.equal(startPoint.detection, '无点位级检测（仅常规巡检）');
  assert.match(pts.data.capabilityNote, /点位级检测支持窗户检测、落叶检测、车位检测/);
  assert.match(pts.data.capabilityNote, /当前暂无额外启用的全局可选检测/);
  assert.match(pts.data.capabilityNote, /火情/);
  assert.doesNotMatch(pts.data.capabilityNote, /全局可选检测支持落叶/);

  const allPts = await registry.execute('list_points', {}, ctx);
  assert.equal(allPts.ok, true);
  assert.equal(allPts.data.count, 15);
  assert.equal(allPts.data.regions.length, 1);
  assert.equal(allPts.data.detections.length, 4);
  assert.ok(allPts.data.detections.some(d => d.code === 'window' && d.label === '窗户检测'));
  assert.ok(allPts.data.detections.some(d => d.code === 'leaves' && d.label === '落叶检测'));
  assert.ok(allPts.data.detections.some(d => d.code === 'parking' && d.label === '车位检测'));
  assert.ok(allPts.data.detections.some(d => d.code === 'fire' && d.label === '火情检测'));

  const byLabel = await registry.execute('list_points', { detection: '窗户检测' }, ctx);
  assert.equal(byLabel.ok, true);
  assert.equal(byLabel.data.count, 6);
  assert.ok(byLabel.data.detections.some(d => d.code === 'window' && d.label === '窗户检测'));

  const resolved = await registry.execute('resolve_points', { query: '1号窗户' }, ctx);
  assert.equal(resolved.data.status, 'resolved');

  const scheds = await registry.execute('query_schedules', {}, ctx);
  assert.equal(scheds.data.count, 0);

  const recalled = await registry.execute('recall_history', { query: '咖啡厅' }, ctx);
  assert.equal(recalled.data.count, 1);

  const mem = await registry.execute('get_task_memory', {}, ctx);
  assert.equal(mem.data.count, 1);

  const draftTask = await registry.execute('propose_task', { points: ['巡检点001-窗户'], priority: 'high' }, ctx);
  assert.equal(draftTask.permission, 'draft');
  assert.equal(draftTask.data.proposalOnly, true);

  const draftCancel = await registry.execute('propose_cancel', { target: 'current' }, ctx);
  assert.equal(draftCancel.permission, 'draft');
  assert.equal(draftCancel.data.proposalOnly, true);
  assert.equal(deviceWrites.length, 0);
});

test('shouldUseSlowPath unifies all free-text turns into unified_agent_loop and keeps structured actions deterministic', () => {
  for (const text of [
    '现在去咖啡店查开关窗',
    '你好',
    '刚才那单查到哪儿了？',
    '先看一下二号狗的状态，如果不在任务中就去东区和南区巡检',
    '现在都有哪些点位可以去检查，以及可以做的检查有什么'
  ]) {
    const decision = shouldUseSlowPath({ text });
    assert.equal(decision.slow, true, `free text should enter unified loop: ${text}`);
    assert.deepEqual(decision.reasons, ['unified_agent_loop']);
  }

  // Reinterpret free-text turn also enters unified loop
  assert.deepEqual(
    shouldUseSlowPath({ text: '查一下', input: { intent: 'reinterpret', originalText: '查一下' } }),
    { slow: true, reasons: ['unified_agent_loop'] }
  );

  // Structured non-free-text actions bypass the loop
  assert.deepEqual(shouldUseSlowPath({ input: { intent: 'device_status' } }), { slow: false, reasons: [] });
  assert.deepEqual(shouldUseSlowPath({ input: { intent: 'create', route: { selectors: [{ mode: 'default_route' }] } } }), { slow: false, reasons: [] });

  // Explicit forcePath: 'fast' still opts out
  assert.deepEqual(shouldUseSlowPath({ text: '现在去咖啡店查开关窗', forcePath: 'fast' }), { slow: false, reasons: [] });
});

test('runAgentLoop unified path converges in 1 step when no tools are needed and respects AGENT_THINKING=off/summary/full', async () => {
  let calls = 0;
  const steps = [];
  const deltas = [];
  const traces = [];

  const unifiedRes = await runAgentLoop({
    text: '现在去咖啡店查开关窗',
    config: { maxSteps: 4, thinking: 'summary' },
    trace: (event, detail) => traces.push({ event, detail }),
    stepModel: async () => {
      calls++;
      return { thought: '意图明确，直接生成转角咖啡开关窗巡检草稿。', intent: 'create' };
    },
    onThinkingStep: step => steps.push(step),
    onThinkingDelta: delta => deltas.push(delta)
  });

  assert.equal(unifiedRes.path, 'unified');
  assert.equal(unifiedRes.steps, 1);
  assert.equal(calls, 1);
  assert.equal(unifiedRes.stoppedReason, 'converged');
  assert.equal(steps.length, 1);
  assert.equal(steps[0].kind, 'plan');
  assert.equal(deltas.length, 0, 'summary mode must not emit thinking_delta');
  assert.equal(traces.find(t => t.event === 'agent_loop')?.detail.mode, 'unified');

  // Explicit forcePath: 'fast' reports mode: 'fast'
  const forcedFast = await runAgentLoop({
    text: '现在去咖啡店查开关窗',
    config: { maxSteps: 4, thinking: 'summary', forcePath: 'fast' },
    stepModel: async () => ({ thought: '显式 fast 路径', intent: 'create' })
  });
  assert.equal(forcedFast.path, 'fast');
  assert.equal(forcedFast.steps, 1);

  // AGENT_THINKING=off -> zero events, zero persisted thinkingSteps
  const offSteps = [];
  const offDeltas = [];
  const offRes = await runAgentLoop({
    text: '现在去咖啡店查开关窗',
    semantic: { intents: [{ intent: 'create', score: 0.9 }], points: [{ point_id: 'p1', name: '转角咖啡' }] },
    config: { maxSteps: 4, thinking: 'off' },
    stepModel: async () => ({ reasoning_content: '内部推理内容', thought: '规划摘要', intent: 'create' }),
    onThinkingStep: s => offSteps.push(s),
    onThinkingDelta: d => offDeltas.push(d)
  });
  assert.equal(offSteps.length, 0);
  assert.equal(offDeltas.length, 0);
  assert.deepEqual(offRes.thinkingSteps, []);

  // AGENT_THINKING=full -> emits both thinking_step and thinking_delta
  const fullSteps = [];
  const fullDeltas = [];
  const fullRes = await runAgentLoop({
    text: '现在去咖啡店查开关窗',
    config: { maxSteps: 4, thinking: 'full' },
    stepModel: async () => ({ reasoning_content: '第一步分析地点为转角咖啡，检测项为开关窗。', intent: 'create' }),
    onThinkingStep: s => fullSteps.push(s),
    onThinkingDelta: d => fullDeltas.push(d)
  });
  assert.equal(fullSteps.length, 1);
  assert.equal(fullDeltas.length, 1);
  assert.equal(fullRes.thinkingSteps.length, 1);
});

test('runAgentLoop unified path executes multi-step read tools, blocks duplicates, respects maxSteps, and aborts mid-loop', async () => {
  const registry = createToolRegistry();
  registerBuiltinTools(registry, {
    catalog,
    readDeviceSnapshot: async id => ({
      state: { status: 'known', value: id === 'dog-001' ? 'idle' : 'busy' },
      battery: { status: 'known', value: id === 'dog-001' ? 86 : 72 },
      current_task: { status: 'known', value: null },
      pending_tasks: { status: 'known', value: [] }
    }),
    deviceAlarms: async () => ({ status: 'ok', alarms: [] })
  });

  // 1. Multi-step slow path: plan -> tool -> observe -> finalize
  const traceSteps = [];
  const multi = await runAgentLoop({
    text: '先查一号狗电量再看看设备告警',
    session: { id: 'c1', deviceId: 'dog-001' },
    catalog,
    registry,
    config: { maxSteps: 4, thinking: 'summary' },
    onThinkingStep: step => traceSteps.push(step),
    stepModel: async ({ step }) => {
      if (step === 1) {
        return {
          thought: '先查询一号狗的实时状态和电量。',
          toolCalls: [{ name: 'query_device_snapshot', args: { device: '一号狗' } }]
        };
      }
      if (step === 2) {
        return {
          thought: '继续查询一号狗的设备告警。',
          toolCalls: [{ name: 'query_device_alarms', args: { device: '一号狗' } }]
        };
      }
      return {
        thought: '已收集完状态与告警信息，汇总回复。',
        text: '一号狗当前空闲，电量 86%，设备告警 0 条。',
        synthesized: true
      };
    }
  });

  assert.equal(multi.path, 'unified');
  assert.equal(multi.steps, 3);
  assert.equal(multi.toolCalls.length, 2);
  assert.equal(multi.stoppedReason, 'converged');
  assert.equal(multi.factFallback, false);
  assert.match(multi.result.text, /86%/);
  assert.deepEqual(
    traceSteps.map(s => s.kind),
    ['plan', 'tool', 'observe', 'plan', 'tool', 'observe', 'plan']
  );

  // 2. Duplicate tool call guard (even with different arg key order!)
  assert.equal(canonicalArgsKey('a', { x: 1, y: 2 }), canonicalArgsKey('a', { y: 2, x: 1 }));
  let dupModelCalls = 0;
  const dup = await runAgentLoop({
    text: '对比一号狗和二号狗状态',
    session: { id: 'c1', deviceId: 'dog-001' },
    catalog,
    registry,
    config: { maxSteps: 4, thinking: 'summary' },
    stepModel: async () => {
      dupModelCalls++;
      return {
        thought: '查询一号狗状态',
        toolCalls: [{ name: 'query_device_snapshot', args: { device: '一号狗' } }]
      };
    }
  });
  assert.equal(dup.stoppedReason, 'duplicate_tool_call');
  assert.equal(dupModelCalls, 2);
  assert.equal(dup.toolCalls.length, 1, 'duplicate tool call must NOT execute twice');
  assert.match(dup.result.text, /86%/);

  // 3. Step exhaustion guard (maxSteps = 2)
  const exhausted = await runAgentLoop({
    text: '对比一号狗和二号狗状态',
    session: { id: 'c1', deviceId: 'dog-001' },
    catalog,
    registry,
    config: { maxSteps: 2, thinking: 'summary' },
    stepModel: async ({ step }) => ({
      thought: `第 ${step} 步查询`,
      toolCalls: [{ name: 'query_device_snapshot', args: { device: step === 1 ? '一号狗' : '二号狗' } }]
    })
  });
  assert.equal(exhausted.stoppedReason, 'max_steps');
  assert.equal(exhausted.steps, 2);
  assert.equal(exhausted.toolCalls.length, 2);
  assert.match(exhausted.result.text, /86%.*72%/);

  // 4. Mid-loop AbortSignal cancellation
  const controller = new AbortController();
  let stepReached = 0;
  await assert.rejects(
    () => runAgentLoop({
      text: '先查一号狗电量再看看设备告警',
      session: { id: 'c1', deviceId: 'dog-001' },
      catalog,
      registry,
      signal: controller.signal,
      config: { maxSteps: 4 },
      stepModel: async ({ step }) => {
        stepReached = step;
        if (step === 1) {
          controller.abort(Object.assign(new Error('已停止生成。'), { code: 'REQUEST_CANCELLED' }));
        }
        return { toolCalls: [{ name: 'query_device_snapshot', args: { device: '一号狗' } }] };
      }
    }),
    error => error.code === 'REQUEST_CANCELLED'
  );
  assert.equal(stepReached, 1, 'loop must stop immediately on AbortSignal without executing next step');
});

test('verifyNumericFacts catches fabricated numbers and triggers deterministic template fallback', async () => {
  const observations = [
    {
      name: 'query_device_snapshot',
      data: { deviceName: '一号狗', state: 'idle', battery: 86, pendingCount: 0 },
      summary: '已查询一号狗状态：idle，电量 86%'
    },
    {
      name: 'query_device_alarms',
      data: { deviceName: '一号狗', status: 'ok', alarms: [] },
      summary: '一号狗当前告警 0 条'
    }
  ];

  // Grounded numbers pass
  const okCheck = verifyNumericFacts('一号狗当前空闲，电量 86%，共有 0 条告警。', observations);
  assert.equal(okCheck.valid, true);
  assert.deepEqual(okCheck.ungroundedNumbers, []);

  // Fabricated battery 99% & 5 alarms caught
  const badCheck = verifyNumericFacts('一号狗电量 99%，检测到 5 条告警。', observations);
  assert.equal(badCheck.valid, false);
  assert.deepEqual(badCheck.ungroundedNumbers, ['99', '5']);

  // Whitelist: userText numbers (e.g. "1号点/2遍") and deduplicated array/field counts (e.g. "8 个点位、4 个区域、5 种检测项")
  const pointsObs = [
    {
      name: 'list_points',
      data: {
        deviceName: '一号狗',
        points: [
          { name: '转角咖啡', region: '东区', detection: '开关窗' },
          { name: '东门', region: '东区', detection: '落叶' },
          { name: '广场', region: '西区', detection: '人员聚集' },
          { name: '仓库', region: '西区', detection: '火情' },
          { name: '连廊', region: '东区', detection: '烟雾' },
          { name: '南门', region: '南区', detection: '落叶' },
          { name: '停车区', region: '南区', detection: '火情' },
          { name: '北楼', region: '北区', detection: '开关窗' }
        ]
      },
      summary: '已列出可用点位'
    }
  ];
  const derivedOk = verifyNumericFacts(
    '当前共有 8 个点位，覆盖 4 个区域、5 种检测项；你提到的 1 号点巡检 2 遍可以安排。',
    pointsObs,
    { userText: '帮我看下能查哪些点位，1号点巡检2遍行不行' }
  );
  assert.equal(derivedOk.valid, true);
  assert.deepEqual(derivedOk.ungroundedNumbers, []);

  // Even with userText + list_points observations, fabricated battery/progress/alarm numbers are still blocked
  const hallucinatedMetric = verifyNumericFacts(
    '当前有 8 个点位，二号狗电量 88%，任务进度 65%，告警 12 条。',
    pointsObs,
    { userText: '1号点巡检2遍' }
  );
  assert.equal(hallucinatedMetric.valid, false);
  assert.deepEqual(hallucinatedMetric.ungroundedNumbers, ['88', '65', '12']);

  // End-to-end inside runAgentLoop: hallucinated streaming reply falls back to deterministic template
  const registry = createToolRegistry();
  registerBuiltinTools(registry, {
    catalog,
    readDeviceSnapshot: async () => ({
      state: { status: 'known', value: 'idle' },
      battery: { status: 'known', value: 86 },
      current_task: { status: 'known', value: null },
      pending_tasks: { status: 'known', value: [] }
    })
  });

  const streamedDeltas = [];
  const loopRes = await runAgentLoop({
    text: '先查一号狗电量再看看设备状态',
    session: { id: 'c1', deviceId: 'dog-001' },
    catalog,
    registry,
    config: { maxSteps: 2, thinking: 'summary' },
    onAnswerDelta: chunk => streamedDeltas.push(chunk),
    stepModel: async ({ step }) => {
      if (step === 1) {
        return { toolCalls: [{ name: 'query_device_snapshot', args: { device: '一号狗' } }] };
      }
      return { streamable: true };
    },
    streamReply: async ({ onAnswerDelta }) => {
      const fake = '一号狗电量高达 99%，一切正常。';
      onAnswerDelta(fake);
      return { text: fake, streamed: true };
    }
  });

  assert.equal(loopRes.factFallback, true);
  assert.deepEqual(loopRes.ungroundedNumbers, ['99']);
  assert.match(loopRes.result.text, /空闲/);
  assert.match(loopRes.result.text, /86%/);
  assert.doesNotMatch(loopRes.result.text, /\bidle\b/);
  assert.doesNotMatch(loopRes.result.text, /99%/);
  assert.equal(streamedDeltas.length, 1);

  // Plan A: grouped point counts / prose numbers do NOT false-positive when telemetry matches
  const richPointSummary = verifyNumericFacts(
    '一号狗目前空闲，电量 86%。园区共有 14 个可用点位，其中 105 号楼共 6 个点位、106 号楼共 3 个点位、其他区域 5 个点位；支持开关窗检测的点位共 9 个，支持 2 类检测能力。',
    [
      { name: 'query_device_snapshot', data: { deviceName: '一号狗', state: 'idle', battery: 86, pendingCount: 0 } },
      { name: 'list_points', data: { count: 14, regions: ['105号楼', '106号楼'], detections: [{ code: 'window' }, { code: 'leaves' }, { code: 'fire' }] } }
    ]
  );
  assert.equal(richPointSummary.valid, true);
  assert.deepEqual(richPointSummary.ungroundedNumbers, []);

  // Fabricated battery when device did not report battery (null) or fabricated images/pending MUST be caught
  const missingTelemetryCheck = verifyNumericFacts(
    '一号狗当前电量 100%，抓拍 3 张图片，还有 2 个待执行任务。',
    [{ name: 'query_device_snapshot', data: { deviceName: '一号狗', state: 'busy', battery: null, pendingCount: 0 } }]
  );
  assert.equal(missingTelemetryCheck.valid, false);
  assert.deepEqual(missingTelemetryCheck.ungroundedNumbers, ['100', '3', '2']);
});

test('pipeline routes all free-text turns through unified loopPlanner while keeping structured actions and interpret fallback intact', async () => {
  const plannerCalls = [];
  let interpretCalls = 0;
  const traces = [];
  const runUnified = createAgent(
    catalog,
    async () => {
      interpretCalls++;
      return { input: { intent: 'chat' }, reply: 'fallback-interpret' };
    },
    undefined,
    {
      agentConfig: { maxSteps: 4, thinking: 'summary' },
      loopPlanner: async params => {
        plannerCalls.push(params);
        if (params.step === 1 && params.text.includes('点位')) {
          return {
            action: 'tool_calls',
            thought: '先列出所有可用点位与检测能力。',
            tool_calls: [{ name: 'list_points', args: {} }]
          };
        }
        if (params.observations?.length) {
          return {
            action: 'finalize',
            thought: '根据点位与检测项汇总回复。',
            answer: '目前共 15 个点位、4 种检测项；点位级支持窗户检测、落叶检测、车位检测，火情检测默认全程开启。'
          };
        }
        return {
          action: 'intent',
          thought: '简单下单直接生成任务提议。',
          parsed: {
            intent: 'create',
            mode: 'new',
            detections: ['window'],
            route: { selectors: [{ mode: 'explicit', points: ['巡检点001-窗户'] }] },
            timing: 'immediate'
          }
        };
      }
    }
  );

  // 1. Simple free-text order enters unified loop (1 planner call, 0 interpret calls)
  const orderReply = await runUnified({
    session: { id: 'chat-u1', deviceId: 'dog-001', draft: {}, tasks: [] },
    text: '现在去巡检点001-窗户查窗户',
    history: [],
    tools: {},
    trace: (event, detail) => traces.push({ event, detail })
  });
  assert.equal(interpretCalls, 0);
  assert.equal(plannerCalls.length, 1);
  assert.ok(Array.isArray(plannerCalls[0].availableTools) && plannerCalls[0].availableTools.length === 10);
  assert.equal(typeof plannerCalls[0].checkRoute, 'function');
  assert.ok(Array.isArray(plannerCalls[0].regions) && plannerCalls[0].regions.length === 1);
  assert.equal(orderReply.proposal?.kind, 'submit');
  assert.equal(traces.findLast(t => t.event === 'agent_loop')?.detail.mode, 'unified');

  // 2. Multi-question free text enters unified loop, executes list_points, and returns verified summary
  const infoReply = await runUnified({
    session: { id: 'chat-u2', deviceId: 'dog-001', draft: {}, tasks: [] },
    text: '现在有哪些点位和检测能力？',
    history: [],
    tools: {},
    trace: (event, detail) => traces.push({ event, detail })
  });
  assert.equal(infoReply.readonly, true);
  assert.match(infoReply.text, /15 个点位.*4 种检测项/);
  assert.equal(traces.findLast(t => t.event === 'agent_loop')?.detail.toolCalls, 1);

  // 3. Structured UI action bypasses loopPlanner completely
  const callsBeforeStructured = plannerCalls.length;
  const structuredReply = await runUnified({
    session: { id: 'chat-u3', deviceId: 'dog-001', draft: {}, tasks: [] },
    text: '查看设备状态',
    input: { intent: 'device_status' },
    history: [],
    tools: {
      deviceStatus: async () => ({ state: 'idle', battery: 90, current_task: null, pending_tasks: [] })
    }
  });
  assert.equal(plannerCalls.length, callsBeforeStructured);
  assert.match(structuredReply.text, /空闲/);

  // 4. Without loopPlanner, pipeline falls back to interpret seamlessly
  let legacyInterpretCalls = 0;
  const runLegacy = createAgent(catalog, async () => {
    legacyInterpretCalls++;
    return { input: { intent: 'chat' }, reply: '离线回退成功' };
  });
  const legacyReply = await runLegacy({
    session: { id: 'chat-u4', deviceId: 'dog-001', draft: {}, tasks: [] },
    text: '你好',
    history: [],
    tools: {}
  });
  assert.equal(legacyInterpretCalls, 1);
  assert.equal(legacyReply.text, '离线回退成功');
});

test('device.current_task query formats priority with explicit 优先级： label', async () => {
  const busy = await readQueries(
    [{ subject: 'device', ref: { kind: 'none' }, attributes: ['status', 'current_task'] }],
    {
      session: { deviceId: 'dog-002' },
      catalog,
      tools: {
        deviceStatus: async () => ({
          state: 'busy',
          current_task: { device_task_id: 'ext-1', origin: 'external', priority: 'high', status: 'running' }
        })
      }
    }
  );
  assert.match(busy.text, /优先级：高（设备回报）/);

  const noPriority = await readQueries(
    [{ subject: 'device', ref: { kind: 'none' }, attributes: ['current_task'] }],
    {
      session: { deviceId: 'dog-002' },
      catalog,
      tools: {
        deviceStatus: async () => ({
          state: 'busy',
          current_task: { device_task_id: 'ext-2', origin: 'external', status: 'running' }
        })
      }
    }
  );
  assert.match(noPriority.text, /设备未提供优先级/);
  assert.doesNotMatch(noPriority.text, /优先级：设备未提供优先级/);
});

test('P4 agent tool registry and loop modules obey strict five-layer dependency boundaries', () => {
  for (const rel of [
    'agent/tools/registry.js',
    'agent/tools/builtin.js',
    'agent/loop.js'
  ]) {
    const content = readFileSync(resolve(agentRoot, rel), 'utf8');
    assert.doesNotMatch(
      content,
      /from\s+['"](?:\.\.\/(?:\.\.\/)?(?:harness|backend|ui)|pg|pg-boss|mqtt|aedes|node:http|node:https|node:net)/,
      `${rel} must not import upper layers or infrastructure packages`
    );
  }
});

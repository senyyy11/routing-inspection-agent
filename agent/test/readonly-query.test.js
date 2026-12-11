import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgent } from '../agent/pipeline.js';
import { catalog } from '../backend/catalog.js';
import { createInterpreter } from '../llm/chat-client.js';
import { readQueries, renderQueryResult, validateQueries } from '../agent/query/readonly-query.js';
import { createConversations } from '../backend/chat-service.js';
import { handle } from '../agent/draft/workflow.js';

const task = { id: 'history', taskId: '08d4a1bd', deviceId: 'dog-001', status: 'completed',
  createdAt: '2026-11-12T13:03:00Z', summary: { route: { selectors: [{ mode: 'default_route' }] },
    priority: 'normal', priority_source: 'default', points: [{ name: '巡检点001-落叶', skill: '落叶检测' }] } };
const query = (subject, attribute, kind = 'none', value) => ({ subject, ref: { kind, ...(value && { value }) }, attributes: [attribute] });

test('a config query and a current-task query never select a completed historical task', async () => {
  const calls = [], trace = [];
  const session = { deviceId: 'dog-001', draft: { count: 2 }, pending: { id: 'pending' }, tasks: [task] };
  const before = structuredClone(session);
  const run = createAgent(catalog, async () => ({ input: { intent: 'query', queries: [
    query('task', 'route', 'current'), query('route_config', 'default_priority') ] } }));
  const result = await run({ session, text: '任务中有没有默认路线，默认是什么优先级', history: [],
    tools: { deviceStatus: async id => { calls.push(id); return { state: 'idle', current_task: null }; },
      readTask: () => assert.fail('completed historical task queried') }, trace: (event, detail) => trace.push({ event, detail }) });
  assert.match(result.text, /一号狗当前空闲，没有进行中的任务[\s\S]*默认路线（共 11 个点位）[\s\S]*普通/);
  assert.deepEqual(calls, ['dog-001']);
  assert.deepEqual(session, before);
  assert.ok(trace.some(item => item.event === 'query_reader'));
});

test('the only historical task requires a choice unless explicitly referred to; its terminal state is local', async () => {
  let ref = 'none';
  const run = createAgent(catalog, async () => ({ input: { intent: 'query', queries: [query('task', 'status', ref)] } }));
  const input = { session: { deviceId: 'dog-001', draft: {}, tasks: [task] }, text: '查任务状态', history: [],
    tools: { readTask: () => assert.fail('terminal task queried on device') } };
  const ambiguous = await run(input);
  assert.equal(ambiguous.queryOptions.length, 1);
  assert.doesNotMatch(ambiguous.text + ambiguous.queryOptions[0].label, /08d4a1bd|history/);
  ref = 'last';
  assert.match((await run(input)).text, /默认路线巡检[\s\S]*已完成/);
});

test('live status and progress use one read, local attributes use the saved snapshot, and unavailable returns the last confirmation', async () => {
  const live = { ...task, id: 'new-task', taskId: 'dev-task-key', status: 'running', createdAt: '2026-11-12T13:04:00Z', updatedAt: task.createdAt,
    summary: { ...task.summary, route: { selectors: [{ mode: 'all', filters: { area: ['南区'] } }] },
      prioritySnapshot: { priority: 'high', priority_source: 'user' } } };
  const session = { deviceId: 'dog-001', tasks: [task, live] };
  const queries = [query('task', 'route', 'last'), { ...query('task', 'status', 'last'), attributes: ['priority', 'status', 'progress'] }];
  let reads = 0;
  const r = await readQueries(queries, { session, catalog, now: +new Date(task.createdAt), tools: {
    readTask: async item => { reads++; assert.equal(item, live); return { status: 'running', progress: 42 }; }
  } });
  assert.match(r.text, /南区全部点位.*未使用默认路线[\s\S]*高（用户指定）.*执行中.*42%/);
  assert.equal(reads, 1);
  const unavailable = await readQueries([query('task', 'status', 'last')], { session, catalog, now: +new Date(task.createdAt),
    tools: { readTask: async () => { throw new Error('offline'); } } });
  assert.equal(unavailable.queryResults[0].status, 'device_unavailable');
  assert.match(unavailable.text, /最后一次确认（今天 21:03）：执行中/);
  assert.doesNotMatch(unavailable.text, /dev-task-key|08d4a1bd/);
});

test('draft lookup enforces expiration and preserves the original priority when defaults change', async () => {
  const pending = { kind: 'submit', state: 'proposed', id: 'draft-uuid', createdAt: 1000, expiresAt: 61_000,
    details: { prioritySnapshot: { priority: 'normal', priority_source: 'default' }, route: task.summary.route } };
  const changed = { ...catalog, skills: { inspection: { ...catalog.skills.inspection, default_priority: 'high' } } };
  const context = { session: { deviceId: 'dog-001', pending }, tools: {}, catalog: changed, now: 2000 };
  const response = await readQueries([query('task', 'priority', 'last'), query('route_config', 'default_priority')], context);
  assert.match(response.text, /待确认.*普通（默认）[\s\S]*默认路线（共 11 个点位）.*高/);
  assert.match((await readQueries([query('draft', 'priority', 'current')], { ...context, now: 61_000 })).text, /当前没有待确认的任务/);
  assert.equal(pending.expiresAt - pending.createdAt, 60_000);
});

test('a user priority is recorded with its source when creating a card', async () => {
  const session = { deviceId: 'dog-001', phase: 'draft', draft: {} };
  const { proposal } = await handle(session, { intent: 'create', route: { selectors: [{ mode: 'default_route', route_id: 'default_1' }] },
    detections: ['window'], timing: 'immediate', priority: 'high' }, {}, catalog);
  assert.deepEqual(proposal.details.prioritySnapshot, { priority: 'high', priority_source: 'user' });
  assert.equal(proposal.draft.priority, 'high');
});

test('named resolution is explicit and unsupported properties stay on the original subject', async () => {
  const another = { ...task, id: 'another', taskId: 'bbbb1234', createdAt: '2026-11-12T12:40:00Z',
    summary: { route: { selectors: [{ mode: 'all', filters: { area: ['南区'] } }] } } };
  const context = { session: { deviceId: 'dog-001', tasks: [another, task] }, tools: {}, catalog, now: +new Date(task.createdAt) };
  const response = await readQueries([query('task', 'route', 'named', '21:03 那个'), query('task', 'route', 'named', '巡检'),
    query('route_config', 'total_distance')], context);
  assert.deepEqual(response.queryResults.map(result => result.status), ['ok', 'need_clarification', 'unsupported']);
  assert.match(response.text, /今天 21:03 创建的默认路线巡检[\s\S]*默认路线可以查询/);
  assert.equal(response.queryOptions.length, 2);
  assert.equal(validateQueries([query('task', 'priority', 'id', task.id)]), null);
  assert.equal(validateQueries(Array(4).fill(query('task', 'priority'))), null);
  assert.equal(validateQueries([{ subject: 'task', attributes: [] }]), null);
  const result = response.queryResults[0];
  for (const invalid of ['漏掉了查询对象', result.subject_label, `${result.subject_label} ${result.values[0].value} 08d4a1bd`]) {
    const rendered = renderQueryResult(result, invalid);
    assert.equal(rendered.template_fallback, true);
    assert.ok(rendered.text.includes(result.subject_label) && rendered.text.includes(result.values[0].value));
    assert.doesNotMatch(rendered.text, /08d4a1bd/);
  }
});

test('a read-only turn logs the raw model output, reference, reader, and reply without saving chat state', async t => {
  const content = JSON.stringify({ intent: 'query', queries: [query('route_config', 'default_priority')] });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content } }] }));
  const logs = [], commits = [];
  const session = { id: 'chat', deviceId: 'dog-001', draft: { count: 2 }, pending: { id: 'pending' }, tasks: [task] };
  const harness = createConversations({ catalog, runTurn: createAgent(catalog, createInterpreter(catalog,
    { MODEL_BASE_URL: 'https://test.invalid', MODEL_NAME: 'mock' })), queryLog: event => logs.push(event),
  device: () => assert.fail('platform query contacted the device'), store: {
    findTurn: async () => [], get: async () => structuredClone(session), history: async () => [], beginTurn: async () => ({ userMessageId: 'user' }),
    commitReply: async (...args) => { commits.push(args.at(-1)); return 'assistant'; }
  } });
  const response = await harness.send('chat', { text: '默认路线的任务优先级是什么' }, () => {});
  assert.deepEqual(response.session.draft, session.draft);
  assert.deepEqual(response.session.pending, session.pending);
  assert.equal(commits[0].readonly, true);
  assert.equal(commits[0].supersededId, null);
  assert.deepEqual(logs[0].evidence.map(item => item.event), ['model_metadata', 'model_output', 'model_validation', 'intent_route', 'query_reference', 'query_reader', 'query_reply', 'draft_change']);
  assert.equal(logs[0].evidence.find(item => item.event === 'model_output').detail.content, content);
  assert.equal(logs[0].reply, response.reply.text);
});

test('an unstructured system answer and a model-generated ID are rejected before any reader runs', async t => {
  const outputs = [{ intent: 'unknown', reply: '优先级是最高级。' }, { intent: 'query', queries: [query('task', 'status', 'id', task.id)] }];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: JSON.stringify(outputs.length > 1 ? outputs.shift() : outputs[0]) } }] }));
  const run = createAgent(catalog, createInterpreter(catalog, { MODEL_BASE_URL: 'https://test.invalid', MODEL_NAME: 'mock' }));
  for (let index = 0; index < 2; index++) {
    const result = await run({ session: { deviceId: 'dog-001', draft: {}, tasks: [task] }, text: '默认路线的优先级是什么', history: [],
      tools: { readTask: () => assert.fail('a rejected query reached a reader') } });
    assert.equal(result.fallback.reason === 'model_unknown' || result.fallback.reason === 'schema_invalid_after_retry', true);
    assert.match(result.text, /你是想查询信息，还是下发任务/);
    assert.doesNotMatch(result.text, /最高级|08d4a1bd/);
  }
});

test('schedule and capability readers use their own data sources', async () => {
  const id = '918db224-47c5-4777-b0e2-bfa68d75a253';
  const rule = { id, device_id: 'dog-001', state: 'active', createdAt: task.createdAt, nextExecutionAt: '2026-11-13T00:00:00Z',
    config: { timing: { label: '每天 08:00', timeZone: 'Asia/Shanghai' }, params: { route: task.summary.route } }, currentPoints: ['巡检点001-落叶'] };
  const context = { session: { deviceId: 'dog-001' }, catalog, tools: {}, now: +new Date(task.createdAt),
    scheduleService: { list: async () => [rule], runs: async key => {
      assert.equal(key, id);
      return [{ planned_at: task.createdAt, state: 'completed' }];
    } } };
  const result = await readQueries([query('schedule', 'list'), { ...query('schedule', 'route', 'named', '每天'), attributes: ['route', 'last_run', 'next_run', 'status'] },
    query('capability', 'skills')], context);
  assert.deepEqual(result.queryResults.map(item => item.status), ['ok', 'ok', 'ok']);
  assert.match(result.text, /每天 08:00.*默认路线：巡检点001-落叶.*已完成.*08:00.*已启用[\s\S]*我可以：巡检/);
  assert.ok(!result.text.includes(id));
});

test('session query reports current selected scope area and target device without needing a pending card', async () => {
  const session = { id: 'chat-area', deviceId: 'dog-001', phase: 'draft', draft: {}, draftDeviceId: 'dog-002' };
  const unset = await readQueries([query('session', 'scope_area')], { session, catalog, tools: {} });
  assert.equal(unset.queryResults[0].status, 'ok');
  assert.match(unset.text, /^当前选定区域：未限定（不限区域；可选区域：默认区域1）。$/);

  const scoped = await readQueries([query('session', 'scope_area')], { session, catalog, tools: {}, uiScopeArea: '默认区域1' });
  assert.equal(scoped.queryResults[0].status, 'ok');
  assert.equal(scoped.text, '当前选定区域：默认区域1（用于限定点位名称解析）。');

  const target = await readQueries([query('session', 'target_device')], { session, catalog, tools: {} });
  assert.equal(target.text, '当前目标设备：二号狗。');
});

test('bound and all device_scope tolerate redundant names and normalize them away', async t => {
  const normalizedBound = validateQueries([{
    subject: 'device', ref: { kind: 'current' }, attributes: ['status', 'battery', 'current_task'],
    device_scope: { scope: 'bound', names: ['现场一号狗'] }
  }]);
  assert.deepEqual(normalizedBound[0].device_scope, { scope: 'bound' });
  const normalizedAll = validateQueries([{
    subject: 'device', attributes: ['status'], device_scope: { scope: 'all', names: [] }
  }]);
  assert.deepEqual(normalizedAll[0].device_scope, { scope: 'all' });
  assert.equal(validateQueries([{ subject: 'device', attributes: ['status'], device_scope: { scope: 'named', names: [] } }]), null);
  assert.equal(validateQueries([{ subject: 'device', attributes: ['status'], device_scope: { scope: 'bound', names: [''] } }]), null);
  assert.equal(validateQueries([{ subject: 'device', attributes: ['status'], device_scope: { scope: 'bound', names: 123 } }]), null);

  const modelJson = JSON.stringify({
    intent: 'query',
    queries: [{ subject: 'device', ref: { kind: 'current' }, attributes: ['status', 'battery', 'current_task'], device_scope: { scope: 'bound', names: ['一号狗'] } }]
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: modelJson } }] }));
  const run = createAgent(catalog, createInterpreter(catalog, { MODEL_BASE_URL: 'https://test.invalid', MODEL_NAME: 'mock' }));
  const reply = await run({
    session: { deviceId: 'dog-001', draft: {}, tasks: [] }, text: '查看设备状态', history: [],
    tools: { deviceStatus: async () => ({ state: 'charging', battery: 73, current_task: null, pending_tasks: [] }) }
  });
  assert.equal(reply.fallback, undefined);
  assert.match(reply.text, /一号狗：正在充电；电量 73%/);
});

test('offline multi-attribute device queries merge duplicate unavailable notices per device', async () => {
  const fetchedAt = '2026-11-24T08:12:24.959Z';
  const now = Date.parse('2026-11-24T08:35:27.466Z');
  const offlineSnapshot = {
    device_id: 'dog-001', reachable: false, freshness: 'last_known', fetched_at: new Date(now).toISOString(),
    state: { kind: 'not_provided' }, battery: { kind: 'not_provided' }, current_task: { kind: 'not_provided' },
    pending_tasks: { kind: 'not_provided' }, position: { kind: 'not_provided' },
    lastKnown: { device_id: 'dog-001', reachable: true, freshness: 'live', fetched_at: fetchedAt, state: { kind: 'known', value: 'charging' } }
  };
  const single = await readQueries([{ subject: 'device', ref: { kind: 'current' }, attributes: ['status', 'battery', 'current_task'] }], {
    session: { deviceId: 'dog-001' }, catalog, now, tools: { readDeviceSnapshot: async () => offlineSnapshot }
  });
  assert.equal(single.queryResults[0].status, 'device_unavailable');
  assert.equal(single.text, '一号狗：状态、电量、当前任务未确认（未取得回执）。暂时无法联系设备，无法确认当前状态。最后一次确认于 16:12：正在充电（可能不是最新）。');
  assert.equal(single.text.match(/暂时无法联系设备/g).length, 1);

  const mixed = await readQueries([{ subject: 'device', ref: { kind: 'none' }, attributes: ['status', 'battery'], device_scope: { scope: 'all' } }], {
    session: { deviceId: 'dog-001' }, catalog, now, tools: {
      readDeviceSnapshot: async id => id === 'dog-001' ? offlineSnapshot : {
        device_id: 'dog-002', reachable: true, freshness: 'live', fetched_at: new Date(now).toISOString(),
        state: { kind: 'known', value: 'idle' }, battery: { kind: 'known', value: 72 },
        current_task: { kind: 'absent' }, pending_tasks: { kind: 'absent' }, position: { kind: 'not_provided' }, invalid: []
      }
    }
  });
  assert.equal(mixed.text, '设备：一号狗：状态、电量未确认（未取得回执）。暂时无法联系设备，无法确认当前状态。最后一次确认于 16:12：正在充电（可能不是最新）\n二号狗：空闲；电量 72%。');
  assert.equal(mixed.text.match(/暂时无法联系设备/g).length, 1);
});

test('capability.detections dynamically reports point, optional global, and always-on capabilities without duplicate suffixes', async () => {
  // 1. Default catalog (window/leaves/parking = point, fire = always_on, 0 optional global)
  const current = await readQueries([query('capability', 'detections')], {
    session: { deviceId: 'dog-001' }, catalog, tools: {}
  });
  assert.match(current.text, /当前检测能力配置：/);
  assert.match(current.text, /点位级检测能力：窗户检测、落叶检测、车位检测/);
  assert.match(current.text, /全局可选检测能力：当前暂无已启用的全局可选检测能力/);
  assert.match(current.text, /默认全程开启：火情检测/);
  assert.doesNotMatch(current.text, /检测检测/);

  // 2. Custom catalog with an enabled global detection dynamically lists it
  const withGlobal = {
    ...catalog,
    detectionCatalog: {
      ...catalog.detectionCatalog,
      smoke: { code: 'smoke', name: '烟雾', scope: 'global', enabled: true, defaultOn: false }
    }
  };
  const extended = await readQueries([query('capability', 'detections')], {
    session: { deviceId: 'dog-001' }, catalog: withGlobal, tools: {}
  });
  assert.match(extended.text, /全局可选检测能力：烟雾检测（全程沿途，单次最多开启 1 项）/);
  assert.doesNotMatch(extended.text, /检测检测/);

  // 3. capability.skills still reports skills cleanly
  const skillsRes = await readQueries([query('capability', 'skills')], {
    session: { deviceId: 'dog-001' }, catalog, tools: {}
  });
  assert.equal(skillsRes.text, '我可以：巡检。');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { catalog, catalogPoint } from '../backend/catalog.js';
import { createAgent } from '../agent/pipeline.js';
import { handle, prepareInspection } from '../agent/draft/workflow.js';
import { scheduleService } from '../backend/schedule/schedules.js';
import { validateRecurrence } from '../backend/schedule/schedule-time.js';
import { validateOutput } from '../llm/output-validator.js';

const newSession = (deviceId = 'dog-001') => ({
  id: crypto.randomUUID(),
  deviceId,
  phase: 'draft',
  draft: {},
  draftVersion: 0
});

function createScheduleHarness(customCatalog = catalog) {
  const store = {
    pool: { query: async () => ({ rows: [] }) },
    locked: async (_id, fn) => fn({ query: async () => ({ rows: [] }) })
  };
  return scheduleService(store, customCatalog, true, 'Asia/Shanghai');
}

function makeMultiRegionCatalog() {
  const mk = (id, name, aliases, regions, capabilities = []) => catalogPoint({
    point_id: id,
    number: id,
    name,
    aliases: [name, ...aliases],
    regions,
    region: regions.join('、'),
    type: '测试点',
    coords: { lng: 117.223, lat: 39.085 },
    description: name,
    capabilities,
    detection: capabilities[0] ?? '',
    available_on: [],
    status: 'enabled'
  });
  const points = [
    mk('1-1', '105号楼南侧西', ['105南西'], ['105号楼'], ['window']),
    mk('2-1', '105号楼南侧中', ['105南中'], ['105号楼'], ['window']),
    mk('3-1', '105号楼南侧东', ['105南东'], ['105号楼'], ['window']),
    mk('1-3', '咖啡厅', ['咖啡店'], ['篮球场'], []),
    mk('2-3', '篮球场过道', ['过道'], ['篮球场', '喷泉'], []),
    mk('3-3', '国旗杆', ['旗杆'], ['喷泉'], []),
    mk('4-3', '东门', ['东大门'], ['东门'], []),
    mk('5-3', '北门', ['北大门'], ['北门'], [])
  ];
  return {
    ...catalog,
    points,
    defaultRoutes: [
      { id: 'default_1', name: '默认路线1', aliases: ['默认路线1'], points: ['1-1', '2-1', '3-1'] },
      { id: 'default_2', name: '默认路线2', aliases: ['默认路线2'], points: ['1-3', '2-3', '3-3'] }
    ],
    defaultRoute: ['1-1', '2-1', '3-1']
  };
}

test('1A. region context is surfaced in route prompts and zero-support capability errors (篮球场 / 喷泉)', async () => {
  const multi = makeMultiRegionCatalog();
  // 105号楼 + 篮球场 -> prompt explains 篮球场区域（咖啡厅、篮球场过道）
  const s1 = newSession();
  const ask1 = await handle(s1, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'all', filters: { area: ['105号楼', '篮球场'] } }] }
  }, {}, multi);
  assert.equal(ask1.proposal, undefined);
  assert.match(ask1.text, /105号楼/);
  assert.match(ask1.text, /篮球场区域（咖啡厅、篮球场过道/);
  assert.ok(ask1.slotOptions.some(o => o.label.includes('窗户')));

  // 喷泉 -> prompt explains 喷泉区域（篮球场过道、国旗杆）
  const s2 = newSession();
  const ask2 = await handle(s2, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'all', filters: { area: ['喷泉'] } }] }
  }, {}, multi);
  assert.equal(ask2.proposal, undefined);
  assert.match(ask2.text, /喷泉区域（篮球场过道、国旗杆/);

  // Zero-support area with window detection -> error includes region context
  const badArea = prepareInspection({
    route: { selectors: [{ mode: 'all', filters: { area: ['喷泉'] } }] },
    detections: ['window'],
    timing: 'immediate'
  }, multi, 'dog-001');
  assert.equal(badArea.routeError?.code, 'POINT_DETECTION');
  assert.match(badArea.text, /喷泉区域（篮球场过道、国旗杆）/);
  assert.match(badArea.text, /暂不支持窗户检测/);
});

test('1B. mixed-capability route auto-matches supporting points, preserves per-point updates, and supports decoupled point_assignments', async () => {
  const mixedRoute = {
    selectors: [{
      mode: 'explicit',
      order: 'as_given',
      points: ['巡检点001-窗户', '巡检点002-窗户', '巡检点001-落叶', '001起点']
    }]
  };

  // Selecting "窗户检测" on mixed-capability route succeeds via capability-aware auto-matching
  const s1 = newSession();
  const ask = await handle(s1, {
    intent: 'create',
    mode: 'new',
    route: mixedRoute
  }, {}, catalog);
  const windowOpt = ask.slotOptions.find(o => o.label.includes('窗户'));
  assert.ok(windowOpt);
  const cardReply = await handle(s1, { intent: 'draft_slot', ...windowOpt.action }, {}, catalog);
  assert.equal(cardReply.errorCode, undefined);
  assert.ok(cardReply.proposal);
  const pts = cardReply.proposal.details.locations;
  assert.equal(pts.length, 4);
  assert.deepEqual(pts.slice(0, 2).map(p => p.detections), [['window'], ['window']]);
  assert.deepEqual(pts.slice(2).map(p => p.detections), [[], []]);
  assert.deepEqual(pts.slice(2).map(p => p.skill), ['常规巡检', '常规巡检']);
  assert.ok(cardReply.proposal.details.notices.some(n => n.code === 'POINT_CAPABILITY_SCOPED'));
  assert.match(cardReply.text, /巡检点001-落叶、001起点不支持窗户检测/);

  // Rewriting the exact same 4 points with explicit per-point detections is NEVER swallowed
  const s2 = newSession();
  await handle(s2, {
    intent: 'create',
    mode: 'new',
    route: mixedRoute
  }, {}, catalog);
  const perPointUpdate = await handle(s2, {
    intent: 'create',
    mode: 'update',
    route: {
      selectors: [{
        mode: 'explicit',
        order: 'as_given',
        points: [
          { point: '巡检点001-窗户', detection: 'window' },
          { point: '巡检点002-窗户', detection: 'routine' },
          { point: '巡检点001-落叶', detection: 'leaves' },
          { point: '001起点', detection: 'routine' }
        ]
      }]
    }
  }, {}, catalog);
  assert.ok(perPointUpdate.proposal);
  assert.deepEqual(
    perPointUpdate.proposal.details.locations.map(p => [p.point_id, p.detections]),
    [
      ['pt-window-001', ['window']],
      ['pt-window-002', []],
      ['pt-leaves-001', ['leaves']],
      ['wp-001', []]
    ]
  );

  // Decoupled point_assignments without rewriting route (heterogeneous per-point demands)
  const validated = validateOutput({
    intent: 'submit_task',
    mode: 'update',
    point_assignments: [
      { target: '巡检点001-窗户', detections: ['window'] },
      { target: '巡检点001-落叶', detections: ['leaves'] },
      { target: '其余', detections: ['routine'] }
    ]
  });
  assert.equal(validated.point_assignments.length, 3);
  const customReply = await handle(s1, validated, {}, catalog);
  assert.ok(customReply.proposal);
  assert.deepEqual(
    customReply.proposal.details.locations.map(p => [p.point_id, p.detections]),
    [
      ['pt-window-001', ['window']],
      ['pt-window-002', []],
      ['pt-leaves-001', ['leaves']],
      ['wp-001', []]
    ]
  );

  // Explicit mismatch on a single unsupported point is still strictly rejected
  const explicitBad = await handle(s1, {
    intent: 'create',
    mode: 'update',
    point_assignments: [{ target: '001起点', detections: ['window'] }]
  }, {}, catalog);
  assert.equal(explicitBad.errorCode, 'POINT_DETECTION');
  assert.equal(explicitBad.proposal, undefined);
});

test('1C. future multi-point-capability catalog scales linearly without combinatorial option explosion', async () => {
  const extendedCatalog = structuredClone(catalog);
  extendedCatalog.detectionCatalog = {
    ...catalog.detectionCatalog,
    meter: { code: 'meter', name: '仪表读数', scope: 'point', enabled: true, defaultOn: false }
  };
  extendedCatalog.detections = { ...catalog.detections, meter: '仪表读数' };
  const meterPoint = extendedCatalog.points.find(p => p.id === 'wp-001');
  meterPoint.capabilities = ['meter'];

  const s = newSession();
  const ask = await handle(s, {
    intent: 'create',
    mode: 'new',
    route: {
      selectors: [{
        mode: 'explicit',
        order: 'as_given',
        points: ['巡检点001-窗户', '巡检点001-落叶', '巡检点001-车位', '001起点', '002途径点']
      }]
    }
  }, {}, extendedCatalog);
  // Linear options: all-point-caps, window, leaves, parking, meter, routine_only (6 options)
  assert.equal(ask.slotOptions.length, 6);
  const allCapsOpt = ask.slotOptions.find(o => o.label.includes('按各点位能力全部执行'));
  assert.ok(allCapsOpt);
  const card = await handle(s, { intent: 'draft_slot', ...allCapsOpt.action }, {}, extendedCatalog);
  assert.ok(card.proposal);
  assert.deepEqual(
    card.proposal.details.locations.map(p => [p.point_id, p.detections]),
    [
      ['pt-window-001', ['window']],
      ['pt-leaves-001', ['leaves']],
      ['pt-parking-001', ['parking']],
      ['wp-001', ['meter']],
      ['wp-002', []]
    ]
  );
});

test('2 & 3. Category 1 daily task requires no endsOn, and schedule clarification replies never trigger draft_mode_missing', async () => {
  const schedules = createScheduleHarness();

  // Issue 3: Category 1 daily task ("每天早上十点去默认区域1进行窗户+落叶检测")
  let nextIntent;
  const run = createAgent(catalog, async () => ({ input: nextIntent }), schedules);
  const sDaily = newSession('dog-001');

  nextIntent = {
    intent: 'create_schedule',
    mode: 'new',
    target_device: { name: '一号狗' },
    skill: 'patrol',
    route: { selectors: [{ mode: 'all', filters: { area: ['默认区域1'] } }] },
    detections: ['window', 'leaves'],
    recurrence: { cron: '0 10 * * *' } // timeZone omitted, endsOn omitted -> Category 1 daily task
  };
  const r1 = await run({ session: sDaily, text: '让一号狗每天早上十点去默认区域1进行窗户+落叶检测', history: [], tools: {} });
  assert.equal(r1.proposal, undefined);
  assert.match(r1.text, /生效日期/);
  assert.doesNotMatch(r1.text, /有效期/);

  // User replies "从明天开始执行" and LLM omits mode -> auto-inferred as update, directly produces Category 1 daily card!
  nextIntent = {
    intent: 'create_schedule',
    recurrence: { cron: '0 10 * * *', startsOn: '2026-12-04', endsOn: null }
  };
  const r2 = await run({ session: sDaily, text: '从明天开始执行', history: [], tools: {} });
  assert.equal(r2.fallbackReason, undefined);
  assert.ok(r2.proposal);
  assert.equal(r2.proposal.kind, 'schedule');
  assert.equal(r2.proposal.details.isDaily, true);
  assert.equal(r2.proposal.details.startsOn, '2026-12-04');
  assert.equal(r2.proposal.details.endsOn, null);

  // Issue 2: Non-daily / missing validity reply without mode -> auto-inferred as update, never asks "修改当前草稿，还是新建任务"
  const sBounded = newSession('dog-001');
  nextIntent = {
    intent: 'create_schedule',
    mode: 'new',
    target_device: { name: '二号狗' },
    skill: 'patrol',
    route: { selectors: [{ mode: 'all', filters: { area: ['默认区域1'] } }] },
    recurrence: { cron: '0 10 * * 1-5', timeZone: 'Asia/Shanghai', startsOn: '2026-12-03' }
  };
  const b1 = await run({ session: sBounded, text: '让二号狗在今年工作日早上十点去默认区域1巡检', history: [], tools: {} });
  assert.ok(b1.slotOptions?.length);
  const allCaps = b1.slotOptions.find(o => o.label.includes('按各点位能力全部执行'));
  assert.ok(allCaps);
  const b2 = await run({ session: sBounded, text: '补充任务草稿', history: [], tools: {}, input: { intent: 'draft_slot', ...allCaps.action } });
  assert.match(b2.text, /有效期/);

  nextIntent = {
    intent: 'create_schedule',
    recurrence: { cron: '0 10 * * 1-5', timeZone: 'Asia/Shanghai', startsOn: '2026-12-03', endsOn: '2026-12-31' }
  };
  const b3 = await run({ session: sBounded, text: '有效期是今年', history: [], tools: {} });
  assert.equal(b3.fallbackReason, undefined);
  assert.ok(b3.proposal);
  assert.equal(b3.proposal.deviceId, 'dog-002');
  assert.equal(b3.proposal.details.endsOn, '2026-12-31');
  assert.equal(b3.proposal.details.isDaily, false);
});

test('4. follow-up convergence asks initial + 2 follow-ups then applies defaults across slots and schedules', async () => {
  const schedules = createScheduleHarness();
  let nextIntent;
  const run = createAgent(catalog, async () => ({ input: nextIntent }), schedules);

  // 4a. task_detections: initial ask -> follow-up 1 -> follow-up 2 (with hint) -> turn 4 defaults to routine_only
  const sDet = newSession('dog-001');
  nextIntent = { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'explicit', points: ['001起点'] }] } };
  const d1 = await run({ session: sDet, text: '去001起点巡检', history: [], tools: {} });
  assert.equal(d1.proposal, undefined);
  assert.equal(sDet.taskDraft.clarify_counts.task_detections, 1);

  nextIntent = { intent: 'chat', reply: '好的' };
  const d2 = await run({ session: sDet, text: '嗯', history: [], tools: {} });
  assert.equal(d2.proposal, undefined);
  assert.equal(sDet.taskDraft.clarify_counts.task_detections, 2);

  const d3 = await run({ session: sDet, text: '随便吧', history: [], tools: {} });
  assert.equal(d3.proposal, undefined);
  assert.equal(sDet.taskDraft.clarify_counts.task_detections, 3);
  assert.match(d3.text, /默认按仅常规巡检/);

  const d4 = await run({ session: sDet, text: '你定吧', history: [], tools: {} });
  assert.ok(d4.proposal);
  assert.deepEqual(d4.proposal.details.global_detections, []);
  assert.ok(d4.proposal.details.notices.some(n => n.code === 'DEFAULT_APPLIED'));

  // 4b. Non-daily schedule missing BOTH startsOn & endsOn:
  // Turn 1 asks BOTH together -> Turn 2 answers only startsOn -> follows up endsOn twice -> Turn 5 defaults endsOn=null
  const sSched = newSession('dog-001');
  nextIntent = {
    intent: 'create_schedule',
    mode: 'new',
    route: { selectors: [{ mode: 'explicit', points: ['巡检点001-落叶'] }] },
    detections: ['leaves'],
    recurrence: { cron: '0 9 * * 1-5' }
  };
  const sc1 = await run({ session: sSched, text: '每周工作日9点去巡检点001-落叶查落叶', history: [], tools: {} });
  assert.equal(sc1.proposal, undefined);
  assert.match(sc1.text, /生效日期和有效期/);
  assert.equal(sSched.taskDraft.clarify_counts['recurrence.startsOn'], 1);
  assert.equal(sSched.taskDraft.clarify_counts['recurrence.endsOn'], 1);

  // Partial answer: only startsOn
  nextIntent = {
    intent: 'create_schedule',
    recurrence: { startsOn: '2026-12-07' }
  };
  const sc2 = await run({ session: sSched, text: '从下周一开始', history: [], tools: {} });
  assert.equal(sc2.proposal, undefined);
  assert.match(sc2.text, /有效期/);
  assert.doesNotMatch(sc2.text, /生效日期/);
  assert.equal(sSched.taskDraft.clarify_counts['recurrence.startsOn'], undefined);
  assert.equal(sSched.taskDraft.clarify_counts['recurrence.endsOn'], 2);

  // Follow-up 2 (still ignores endsOn)
  nextIntent = { intent: 'chat', reply: '嗯' };
  const sc3 = await run({ session: sSched, text: '先不管', history: [], tools: {} });
  assert.equal(sc3.proposal, undefined);
  assert.equal(sSched.taskDraft.clarify_counts['recurrence.endsOn'], 3);
  assert.match(sc3.text, /长期有效/);

  // Turn after 2nd follow-up -> defaults endsOn=null and produces schedule confirmation card
  const sc4 = await run({ session: sSched, text: '按默认吧', history: [], tools: {} });
  assert.ok(sc4.proposal);
  assert.equal(sc4.proposal.details.startsOn, '2026-12-07');
  assert.equal(sc4.proposal.details.endsOn, null);
  assert.ok(sc4.proposal.details.notices.some(n => n.code === 'DEFAULT_APPLIED'));

  // 4c. DEFAULT_ROUTE_AMBIGUOUS converges to 默认路线1 after initial + 2 follow-ups (multi-default-route catalog)
  const multi = makeMultiRegionCatalog();
  let nextMultiIntent;
  const runMulti = createAgent(multi, async () => ({ input: nextMultiIntent }), createScheduleHarness(multi));
  const sRoute = newSession('dog-001');
  nextMultiIntent = { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'default_route' }] }, detections: ['window'] };
  const rt1 = await runMulti({ session: sRoute, text: '走默认路线查窗户', history: [], tools: {} });
  assert.equal(rt1.errorCode, 'DEFAULT_ROUTE_AMBIGUOUS');
  assert.equal(sRoute.taskDraft.clarify_counts.default_route, 1);

  nextMultiIntent = { intent: 'create', mode: 'update', route: { selectors: [{ mode: 'default_route' }] } };
  const rt2 = await runMulti({ session: sRoute, text: '就默认路线', history: [], tools: {} });
  assert.equal(rt2.errorCode, 'DEFAULT_ROUTE_AMBIGUOUS');
  assert.equal(sRoute.taskDraft.clarify_counts.default_route, 2);

  const rt3 = await runMulti({ session: sRoute, text: '默认就行', history: [], tools: {} });
  assert.equal(rt3.errorCode, 'DEFAULT_ROUTE_AMBIGUOUS');
  assert.equal(sRoute.taskDraft.clarify_counts.default_route, 3);
  assert.match(rt3.text, /默认路线/);

  const rt4 = await runMulti({ session: sRoute, text: '随便选一条', history: [], tools: {} });
  assert.ok(rt4.proposal);
  assert.deepEqual(rt4.proposal.details.locations.map(p => p.point_id), ['1-1', '2-1', '3-1']);
  assert.ok(rt4.proposal.details.notices.some(n => n.code === 'DEFAULT_APPLIED'));

  // 4d. Pronoun device without focus converges to session default device after initial + 2 follow-ups
  const sDev = newSession('dog-002');
  nextIntent = {
    intent: 'create', mode: 'new',
    target_device: { ref: 'focus' },
    route: { selectors: [{ mode: 'explicit', points: ['巡检点001-落叶'] }] },
    detections: ['leaves']
  };
  await run({ session: sDev, text: '让它去巡检点001-落叶查落叶', history: [], tools: {} });
  assert.equal(sDev.taskDraft.clarify_counts.target_device, 1);
  nextIntent = { intent: 'chat', reply: '嗯' };
  await run({ session: sDev, text: '嗯', history: [], tools: {} });
  assert.equal(sDev.taskDraft.clarify_counts.target_device, 2);
  const dev3 = await run({ session: sDev, text: '随便', history: [], tools: {} });
  assert.equal(sDev.taskDraft.clarify_counts.target_device, 3);
  assert.match(dev3.text, /当前会话设备/);
  const dev4 = await run({ session: sDev, text: '好', history: [], tools: {} });
  assert.ok(dev4.proposal);
  assert.equal(dev4.proposal.deviceId, 'dog-002');
  assert.ok(dev4.proposal.details.notices.some(n => n.code === 'DEFAULT_APPLIED'));

  // 4e. Scheduled one-off task missing startAt converges to immediate after initial + 2 follow-ups
  const sTime = newSession('dog-001');
  nextIntent = {
    intent: 'create', mode: 'new',
    route: { selectors: [{ mode: 'explicit', points: ['巡检点001-落叶'] }] },
    detections: ['leaves'],
    timing: 'scheduled'
  };
  await run({ session: sTime, text: '预约去巡检点001-落叶查落叶', history: [], tools: {} });
  assert.equal(sTime.taskDraft.clarify_counts.execute_at, 1);
  nextIntent = { intent: 'chat', reply: '嗯' };
  await run({ session: sTime, text: '等会说', history: [], tools: {} });
  assert.equal(sTime.taskDraft.clarify_counts.execute_at, 2);
  const t3 = await run({ session: sTime, text: '随便', history: [], tools: {} });
  assert.equal(sTime.taskDraft.clarify_counts.execute_at, 3);
  assert.match(t3.text, /立即执行/);
  const t4 = await run({ session: sTime, text: '按默认吧', history: [], tools: {} });
  assert.ok(t4.proposal);
  assert.equal(t4.proposal.details.time, '立即执行');
  assert.ok(t4.proposal.details.notices.some(n => n.code === 'DEFAULT_APPLIED'));

  // 4f. Category 1 daily schedule missing startsOn converges to today after initial + 2 follow-ups
  const sDailyDef = newSession('dog-001');
  nextIntent = {
    intent: 'create_schedule', mode: 'new',
    route: { selectors: [{ mode: 'explicit', points: ['巡检点001-落叶'] }] },
    detections: ['leaves'],
    recurrence: { cron: '0 10 * * *' }
  };
  await run({ session: sDailyDef, text: '每天十点去巡检点001-落叶查落叶', history: [], tools: {} });
  assert.equal(sDailyDef.taskDraft.clarify_counts['recurrence.startsOn'], 1);
  nextIntent = { intent: 'chat', reply: '嗯' };
  await run({ session: sDailyDef, text: '嗯', history: [], tools: {} });
  const dd3 = await run({ session: sDailyDef, text: '你定', history: [], tools: {} });
  assert.equal(sDailyDef.taskDraft.clarify_counts['recurrence.startsOn'], 3);
  assert.match(dd3.text, /从今天起生效/);
  const dd4 = await run({ session: sDailyDef, text: '好', history: [], tools: {} });
  assert.ok(dd4.proposal);
  assert.equal(dd4.proposal.details.isDaily, true);
  assert.equal(dd4.proposal.details.endsOn, null);
  assert.match(dd4.proposal.details.startsOn, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(dd4.proposal.details.notices.some(n => n.code === 'DEFAULT_APPLIED'));

  // 4g. Category 1 daily recurrence validation defaults timeZone and endsOn cleanly
  const dailyRule = validateRecurrence({ cron: '0 10 * * *', startsOn: '2026-12-04' }, { defaultTimeZone: 'Asia/Shanghai' });
  assert.equal(dailyRule.isDaily, true);
  assert.equal(dailyRule.timeZone, 'Asia/Shanghai');
  assert.equal(dailyRule.endsOn, null);
});

test('5. explicit route expands pure region names, catches unknown places like 花园, preserves route on POINT_DETECTION, and keeps detections across choose_location', async () => {
  const multi = makeMultiRegionCatalog();
  // 5a. "篮球场和花园" in explicit -> 篮球场 expands as region, 花园 immediately reported as POINT_NOT_FOUND
  const s1 = newSession();
  const r1 = await handle(s1, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'explicit', order: 'as_given', points: ['篮球场', '花园'] }] },
    detections: ['window']
  }, {}, multi);
  assert.equal(r1.errorCode, 'POINT_NOT_FOUND');
  assert.match(r1.text, /没有找到点位或区域「花园」/);
  assert.doesNotMatch(r1.text, /「篮球场」对应多个点位/);

  // 5b. "篮球场过道" + "喷泉" in explicit -> 喷泉 expands as region & deduplicates cleanly (no POINT_AMBIGUOUS)
  const s2 = newSession();
  const r2 = await handle(s2, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'explicit', order: 'as_given', points: ['篮球场过道', '喷泉'] }] },
    detections: ['routine']
  }, {}, multi);
  assert.equal(r2.errorCode, undefined);
  assert.ok(r2.proposal);
  assert.deepEqual(r2.proposal.details.locations.map(p => p.point_id), ['2-3', '3-3']);
  assert.deepEqual(r2.proposal.details.global_detections, []);

  // 5c. Valid route + unsupported detection (POINT_DETECTION) preserves route so follow-up "仅常规巡检" works directly
  const s3 = newSession();
  const badDet = await handle(s3, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'explicit', order: 'as_given', points: ['篮球场', '喷泉那面'] }] },
    detections: ['window']
  }, {}, multi);
  assert.equal(badDet.errorCode, 'POINT_DETECTION');
  assert.equal(s3.taskDraft.slots.route.state, 'filled');
  assert.deepEqual(s3.taskDraft.slots.route.value.materialized_points, ['1-3', '2-3', '3-3']);
  assert.equal(s3.taskDraft.slots.task_detections.state, 'empty');

  const switchedToRoutine = await handle(s3, {
    intent: 'create',
    mode: 'update',
    detections: ['routine']
  }, {}, multi);
  assert.equal(switchedToRoutine.errorCode, undefined);
  assert.ok(switchedToRoutine.proposal);
  assert.deepEqual(switchedToRoutine.proposal.details.locations.map(p => p.point_id), ['1-3', '2-3', '3-3']);

  // 5d. choose_location preserves task_detections from the triggering turn (tested on default catalog)
  const s4 = newSession();
  const amb = await handle(s4, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'explicit', points: ['落叶'] }] },
    detections: ['leaves']
  }, {}, catalog);
  assert.equal(amb.errorCode, 'POINT_AMBIGUOUS');
  assert.ok(amb.locationChoice?.id);
  const picked = await handle(s4, {
    intent: 'choose_location',
    id: amb.locationChoice.id,
    pointId: 'pt-leaves-001'
  }, {}, catalog);
  assert.ok(picked.proposal);
  assert.deepEqual(picked.proposal.details.locations.map(p => p.point_id), ['pt-leaves-001']);
  assert.deepEqual(picked.proposal.details.locations[0].detections, ['leaves']);
});

test('6. Strategy A: point/region name collision disambiguates cleanly, respects suffix hints, and defaults to whole region after 2 follow-ups', async () => {
  const collidingCatalog = makeMultiRegionCatalog();
  collidingCatalog.points.push(catalogPoint({
    point_id: '6-3',
    number: '6-3',
    name: '东门广场',
    aliases: ['6-3', '6-3号点'],
    regions: ['东门'],
    region: '东门',
    type: '广场',
    coords: { lng: 117.223, lat: 39.085 },
    description: '东门广场巡检点',
    capabilities: [],
    detection: '',
    available_on: [],
    status: 'enabled'
  }));

  // 6a. Context suffixes bypass collision directly: "东门区域" -> 2 points, "东门点位" -> 1 point
  const regionDirect = await handle(newSession(), {
    intent: 'create', mode: 'new',
    route: { selectors: [{ mode: 'explicit', points: ['东门区域'] }] },
    detections: ['routine']
  }, {}, collidingCatalog);
  assert.ok(regionDirect.proposal);
  assert.deepEqual(regionDirect.proposal.details.locations.map(p => p.point_id), ['4-3', '6-3']);

  const pointDirect = await handle(newSession(), {
    intent: 'create', mode: 'new',
    route: { selectors: [{ mode: 'explicit', points: ['东门点位'] }] },
    detections: ['routine']
  }, {}, collidingCatalog);
  assert.ok(pointDirect.proposal);
  assert.deepEqual(pointDirect.proposal.details.locations.map(p => p.point_id), ['4-3']);

  // 6b. Bare "东门" triggers POINT_REGION_AMBIGUOUS with 2 buttons; clicking either resolves immediately with preserved detections
  const sPickRegion = newSession();
  const amb1 = await handle(sPickRegion, {
    intent: 'create', mode: 'new',
    route: { selectors: [{ mode: 'explicit', order: 'as_given', points: ['东门', '喷泉'] }] },
    detections: ['routine']
  }, {}, collidingCatalog);
  assert.equal(amb1.errorCode, 'POINT_REGION_AMBIGUOUS');
  assert.equal(amb1.slotOptions.length, 2);
  assert.match(amb1.slotOptions[0].label, /整个区域/);
  assert.match(amb1.slotOptions[1].label, /单个点位/);
  const pickedRegion = await handle(sPickRegion, { intent: 'draft_slot', ...amb1.slotOptions[0].action }, {}, collidingCatalog);
  assert.ok(pickedRegion.proposal);
  assert.deepEqual(pickedRegion.proposal.details.locations.map(p => p.point_id), ['4-3', '6-3', '2-3', '3-3']);

  const sPickSingle = newSession();
  const amb2 = await handle(sPickSingle, {
    intent: 'create', mode: 'new',
    route: { selectors: [{ mode: 'explicit', order: 'as_given', points: ['东门', '喷泉'] }] },
    detections: ['routine']
  }, {}, collidingCatalog);
  const pickedSingle = await handle(sPickSingle, { intent: 'draft_slot', ...amb2.slotOptions[1].action }, {}, collidingCatalog);
  assert.ok(pickedSingle.proposal);
  assert.deepEqual(pickedSingle.proposal.details.locations.map(p => p.point_id), ['4-3', '2-3', '3-3']);

  // 6c. Follow-up convergence: initial ask + 2 follow-ups -> Turn 4 defaults to whole region
  let nextIntent;
  const run = createAgent(collidingCatalog, async () => ({ input: nextIntent }));
  const sConv = newSession();
  nextIntent = {
    intent: 'create', mode: 'new',
    route: { selectors: [{ mode: 'explicit', points: ['东门'] }] },
    detections: ['routine']
  };
  const c1 = await run({ session: sConv, text: '去东门常规巡检', history: [], tools: {} });
  assert.equal(c1.errorCode, 'POINT_REGION_AMBIGUOUS');
  assert.equal(sConv.taskDraft.clarify_counts.point_region, 1);

  nextIntent = { intent: 'chat', reply: '嗯' };
  const c2 = await run({ session: sConv, text: '嗯', history: [], tools: {} });
  assert.equal(c2.proposal, undefined);
  assert.equal(sConv.taskDraft.clarify_counts.point_region, 2);

  const c3 = await run({ session: sConv, text: '随便', history: [], tools: {} });
  assert.equal(c3.proposal, undefined);
  assert.equal(sConv.taskDraft.clarify_counts.point_region, 3);
  assert.match(c3.text, /「东门」整个区域/);

  const c4 = await run({ session: sConv, text: '你定吧', history: [], tools: {} });
  assert.ok(c4.proposal);
  assert.deepEqual(c4.proposal.details.locations.map(p => p.point_id), ['4-3', '6-3']);
  assert.ok(c4.proposal.details.notices.some(n => n.code === 'DEFAULT_APPLIED'));
});

test('7. single global detection limit intercepts multi-global requests, preserves route and point detections on resolution', async () => {
  const dualGlobalCatalog = structuredClone(catalog);
  dualGlobalCatalog.detectionCatalog = {
    ...catalog.detectionCatalog,
    smoke: { code: 'smoke', name: '烟雾检测', scope: 'global', enabled: true, defaultOn: false },
    illegal_parking: { code: 'illegal_parking', name: '车辆违停', scope: 'global', enabled: true, defaultOn: false }
  };
  dualGlobalCatalog.detections = { ...catalog.detections, smoke: '烟雾检测', illegal_parking: '车辆违停' };

  // 7a. Same-turn multi-global (window + smoke + illegal_parking) -> intercepted with GLOBAL_DETECTION_CONFLICT,
  //     valid route is preserved, and conflict buttons preserve point-level window detection!
  const s1 = newSession();
  const conflict = await handle(s1, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'all', filters: { area: ['默认区域1'], detection: ['window'] } }] },
    detections: ['window', 'smoke', 'illegal_parking']
  }, {}, dualGlobalCatalog);
  assert.equal(conflict.errorCode, 'GLOBAL_DETECTION_CONFLICT');
  assert.equal(conflict.proposal, undefined);
  assert.match(conflict.text, /仅支持开启 1 项全局检测/);
  assert.equal(s1.taskDraft.slots.route.state, 'filled');
  assert.equal(s1.taskDraft.slots.route.value.materialized_points.length, 6);
  assert.equal(conflict.slotOptions.length, 3);
  const keepSmoke = conflict.slotOptions.find(o => o.label.includes('烟雾'));
  const keepParking = conflict.slotOptions.find(o => o.label.includes('车辆违停'));
  assert.ok(keepSmoke);
  assert.ok(keepParking);

  const resolved = await handle(s1, { intent: 'draft_slot', ...keepParking.action }, {}, dualGlobalCatalog);
  assert.equal(resolved.errorCode, undefined);
  assert.ok(resolved.proposal);
  assert.deepEqual(resolved.proposal.details.global_detections, ['illegal_parking']);
  assert.deepEqual(resolved.proposal.details.locations.map(p => p.detections), Array(6).fill(['window']));

  // 7b. Cross-point multi-global ("001起点查烟雾，002途径点查车辆违停") -> intercepted with GLOBAL_DETECTION_CONFLICT
  const crossBad = prepareInspection({
    route: {
      selectors: [{
        mode: 'explicit',
        order: 'as_given',
        points: [
          { point: '001起点', detection: 'smoke' },
          { point: '002途径点', detection: 'illegal_parking' }
        ]
      }]
    },
    timing: 'immediate'
  }, dualGlobalCatalog, 'dog-001');
  assert.equal(crossBad.routeError?.code, 'GLOBAL_DETECTION_CONFLICT');
  assert.match(crossBad.text, /仅支持开启 1 项全局检测/);

  // 7c. Single global + point-level detection succeeds cleanly
  const singleOk = prepareInspection({
    route: { selectors: [{ mode: 'all', filters: { area: ['默认区域1'], detection: ['window'] } }] },
    detections: ['window', 'illegal_parking'],
    timing: 'immediate'
  }, dualGlobalCatalog, 'dog-001');
  assert.equal(singleOk.routeError, undefined);
  assert.deepEqual(singleOk.command.global_detections, ['illegal_parking']);
  assert.deepEqual(singleOk.command.points.map(p => p.detections), Array(6).fill(['window']));
});

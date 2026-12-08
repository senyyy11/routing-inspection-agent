import assert from 'node:assert/strict';
import test from 'node:test';
import { catalog } from '../backend/catalog.js';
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

function createScheduleHarness() {
  const store = {
    pool: { query: async () => ({ rows: [] }) },
    locked: async (_id, fn) => fn({ query: async () => ({ rows: [] }) })
  };
  return scheduleService(store, catalog, true, 'Asia/Shanghai');
}

test('1A. region context is surfaced in route prompts and zero-support capability errors (篮球场 / 喷泉)', async () => {
  // 105号楼 + 篮球场 -> prompt explains 篮球场区域（咖啡厅、篮球场过道）
  const s1 = newSession();
  const ask1 = await handle(s1, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'all', filters: { area: ['105号楼', '篮球场'] } }] }
  }, {}, catalog);
  assert.equal(ask1.proposal, undefined);
  assert.match(ask1.text, /105号楼/);
  assert.match(ask1.text, /篮球场区域（咖啡厅、篮球场过道/);
  assert.ok(ask1.slotOptions.some(o => o.label.includes('开关窗')));

  // 喷泉 -> prompt explains 喷泉区域（篮球场过道、国旗杆）
  const s2 = newSession();
  const ask2 = await handle(s2, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'all', filters: { area: ['喷泉'] } }] }
  }, {}, catalog);
  assert.equal(ask2.proposal, undefined);
  assert.match(ask2.text, /喷泉区域（篮球场过道、国旗杆/);

  // Zero-support area with window detection -> error includes region context
  const badArea = prepareInspection({
    route: { selectors: [{ mode: 'all', filters: { area: ['喷泉'] } }] },
    detections: ['window'],
    timing: 'immediate'
  }, catalog, 'dog-001');
  assert.equal(badArea.routeError?.code, 'POINT_DETECTION');
  assert.match(badArea.text, /喷泉区域（篮球场过道、国旗杆）/);
  assert.match(badArea.text, /暂不支持开关窗检测/);
});

test('1B. mixed-capability route auto-matches supporting points, preserves per-point updates, and supports decoupled point_assignments', async () => {
  // Selecting "开关窗检测" on 105号楼 + 篮球场 succeeds via capability-aware auto-matching
  const s1 = newSession();
  const ask = await handle(s1, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'all', filters: { area: ['105号楼', '篮球场'] } }] }
  }, {}, catalog);
  const windowOpt = ask.slotOptions.find(o => o.label.includes('开关窗') && !o.label.includes('落叶'));
  assert.ok(windowOpt);
  const cardReply = await handle(s1, { intent: 'draft_slot', ...windowOpt.action }, {}, catalog);
  assert.equal(cardReply.errorCode, undefined);
  assert.ok(cardReply.proposal);
  const pts = cardReply.proposal.details.locations;
  assert.equal(pts.length, 8);
  assert.deepEqual(pts.slice(0, 6).map(p => p.detections), Array(6).fill(['window']));
  assert.deepEqual(pts.slice(6).map(p => p.detections), [[], []]);
  assert.deepEqual(pts.slice(6).map(p => p.skill), ['常规巡检', '常规巡检']);
  assert.ok(cardReply.proposal.details.notices.some(n => n.code === 'POINT_CAPABILITY_SCOPED'));
  assert.match(cardReply.text, /篮球场区域（咖啡厅、篮球场过道）不支持开关窗检测/);

  // Rewriting the exact same 8 points with explicit per-point detections is NEVER swallowed
  const s2 = newSession();
  await handle(s2, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'all', filters: { area: ['105号楼', '篮球场'] } }] }
  }, {}, catalog);
  const perPointUpdate = await handle(s2, {
    intent: 'create',
    mode: 'update',
    route: {
      selectors: [{
        mode: 'explicit',
        order: 'as_given',
        points: [
          { point: '105号楼南侧西', detection: 'window' },
          { point: '105号楼南侧中', detection: 'window' },
          { point: '105号楼南侧东', detection: 'window' },
          { point: '105号楼北侧东', detection: 'window' },
          { point: '105号楼北侧中', detection: 'window' },
          { point: '105号楼北侧西', detection: 'window' },
          { point: '咖啡厅', detection: 'routine' },
          { point: '篮球场过道', detection: 'routine' }
        ]
      }]
    }
  }, {}, catalog);
  assert.ok(perPointUpdate.proposal);
  assert.deepEqual(
    perPointUpdate.proposal.details.locations.map(p => [p.point_id, p.detections]),
    [
      ['1-1', ['window']], ['2-1', ['window']], ['3-1', ['window']],
      ['4-1', ['window']], ['5-1', ['window']], ['6-1', ['window']],
      ['1-3', []], ['2-3', []]
    ]
  );

  // Decoupled point_assignments without rewriting route (heterogeneous per-point demands)
  const validated = validateOutput({
    intent: 'submit_task',
    mode: 'update',
    point_assignments: [
      { target: '105号楼南侧', detections: ['window'] },
      { target: '105号楼北侧', detections: ['routine'] },
      { target: '其余', detections: ['routine'] }
    ]
  });
  assert.equal(validated.point_assignments.length, 3);
  const customReply = await handle(s1, validated, {}, catalog);
  assert.ok(customReply.proposal);
  assert.deepEqual(
    customReply.proposal.details.locations.map(p => [p.point_id, p.detections]),
    [
      ['1-1', ['window']], ['2-1', ['window']], ['3-1', ['window']],
      ['4-1', []], ['5-1', []], ['6-1', []],
      ['1-3', []], ['2-3', []]
    ]
  );

  // Explicit mismatch on a single unsupported point is still strictly rejected
  const explicitBad = await handle(s1, {
    intent: 'create',
    mode: 'update',
    point_assignments: [{ target: '咖啡厅', detections: ['window'] }]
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
  const meterPoint = extendedCatalog.points.find(p => p.id === '4-3');
  meterPoint.capabilities = ['meter'];

  const s = newSession();
  const ask = await handle(s, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'explicit', order: 'as_given', points: ['105号楼南侧西', '东门', '咖啡厅'] }] }
  }, {}, extendedCatalog);
  // Linear options: window, meter, all-point-caps, leaves, routine_only (5 options)
  assert.equal(ask.slotOptions.length, 5);
  const allCapsOpt = ask.slotOptions.find(o => o.label.includes('按各点位能力全部执行'));
  assert.ok(allCapsOpt);
  const card = await handle(s, { intent: 'draft_slot', ...allCapsOpt.action }, {}, extendedCatalog);
  assert.ok(card.proposal);
  assert.deepEqual(
    card.proposal.details.locations.map(p => [p.point_id, p.detections]),
    [['1-1', ['window']], ['4-3', ['meter']], ['1-3', []]]
  );
});

test('2 & 3. Category 1 daily task requires no endsOn, and schedule clarification replies never trigger draft_mode_missing', async () => {
  const schedules = createScheduleHarness();

  // Issue 3: Category 1 daily task ("每天早上十点去106号楼区域进行开关窗+落叶检测")
  let nextIntent;
  const run = createAgent(catalog, async () => ({ input: nextIntent }), schedules);
  const sDaily = newSession('dog-001');

  nextIntent = {
    intent: 'create_schedule',
    mode: 'new',
    target_device: { name: '一号狗' },
    skill: 'patrol',
    route: { selectors: [{ mode: 'all', filters: { area: ['106号楼'] } }] },
    detections: ['window', 'leaves'],
    recurrence: { cron: '0 10 * * *' } // timeZone omitted, endsOn omitted -> Category 1 daily task
  };
  const r1 = await run({ session: sDaily, text: '让一号狗每天早上十点去106号楼区域进行开关窗+落叶检测', history: [], tools: {} });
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
    route: { selectors: [{ mode: 'all', filters: { area: ['105号楼'] } }] },
    recurrence: { cron: '0 10 * * 1-5', timeZone: 'Asia/Shanghai', startsOn: '2026-12-03' }
  };
  const b1 = await run({ session: sBounded, text: '让二号狗在今年工作日早上十点去105号楼巡检', history: [], tools: {} });
  assert.ok(b1.slotOptions?.length);
  const combo = b1.slotOptions.find(o => o.label.includes('开关窗') && o.label.includes('落叶'));
  const b2 = await run({ session: sBounded, text: '补充任务草稿', history: [], tools: {}, input: { intent: 'draft_slot', ...combo.action } });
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
  nextIntent = { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'explicit', points: ['东门'] }] } };
  const d1 = await run({ session: sDet, text: '去东门巡检', history: [], tools: {} });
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
    route: { selectors: [{ mode: 'explicit', points: ['东门'] }] },
    detections: ['leaves'],
    recurrence: { cron: '0 9 * * 1-5' }
  };
  const sc1 = await run({ session: sSched, text: '每周工作日9点去东门查落叶', history: [], tools: {} });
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

  // 4c. DEFAULT_ROUTE_AMBIGUOUS converges to 默认路线1 after initial + 2 follow-ups
  const sRoute = newSession('dog-001');
  nextIntent = { intent: 'create', mode: 'new', route: { selectors: [{ mode: 'default_route' }] }, detections: ['window'] };
  const rt1 = await run({ session: sRoute, text: '走默认路线查开关窗', history: [], tools: {} });
  assert.equal(rt1.errorCode, 'DEFAULT_ROUTE_AMBIGUOUS');
  assert.equal(sRoute.taskDraft.clarify_counts.default_route, 1);

  nextIntent = { intent: 'create', mode: 'update', route: { selectors: [{ mode: 'default_route' }] } };
  const rt2 = await run({ session: sRoute, text: '就默认路线', history: [], tools: {} });
  assert.equal(rt2.errorCode, 'DEFAULT_ROUTE_AMBIGUOUS');
  assert.equal(sRoute.taskDraft.clarify_counts.default_route, 2);

  const rt3 = await run({ session: sRoute, text: '默认就行', history: [], tools: {} });
  assert.equal(rt3.errorCode, 'DEFAULT_ROUTE_AMBIGUOUS');
  assert.equal(sRoute.taskDraft.clarify_counts.default_route, 3);
  assert.match(rt3.text, /默认路线1/);

  const rt4 = await run({ session: sRoute, text: '随便选一条', history: [], tools: {} });
  assert.ok(rt4.proposal);
  assert.deepEqual(rt4.proposal.details.locations.map(p => p.point_id), ['1-1', '2-1', '3-1', '4-1', '5-1', '6-1']);
  assert.ok(rt4.proposal.details.notices.some(n => n.code === 'DEFAULT_APPLIED'));

  // 4d. Pronoun device without focus converges to session default device after initial + 2 follow-ups
  const sDev = newSession('dog-002');
  nextIntent = {
    intent: 'create', mode: 'new',
    target_device: { ref: 'focus' },
    route: { selectors: [{ mode: 'explicit', points: ['东门'] }] },
    detections: ['leaves']
  };
  await run({ session: sDev, text: '让它去东门查落叶', history: [], tools: {} });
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
    route: { selectors: [{ mode: 'explicit', points: ['东门'] }] },
    detections: ['leaves'],
    timing: 'scheduled'
  };
  await run({ session: sTime, text: '预约去东门查落叶', history: [], tools: {} });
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
    route: { selectors: [{ mode: 'explicit', points: ['东门'] }] },
    detections: ['leaves'],
    recurrence: { cron: '0 10 * * *' }
  };
  await run({ session: sDailyDef, text: '每天十点去东门查落叶', history: [], tools: {} });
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
  // 5a. "篮球场和花园" in explicit -> 篮球场 expands as region, 花园 immediately reported as POINT_NOT_FOUND
  const s1 = newSession();
  const r1 = await handle(s1, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'explicit', order: 'as_given', points: ['篮球场', '花园'] }] },
    detections: ['window']
  }, {}, catalog);
  assert.equal(r1.errorCode, 'POINT_NOT_FOUND');
  assert.match(r1.text, /没有找到点位或区域「花园」/);
  assert.doesNotMatch(r1.text, /「篮球场」对应多个点位/);

  // 5b. "篮球场过道" + "喷泉" in explicit -> 喷泉 expands as region & deduplicates cleanly (no POINT_AMBIGUOUS)
  const s2 = newSession();
  const r2 = await handle(s2, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'explicit', order: 'as_given', points: ['篮球场过道', '喷泉'] }] },
    detections: ['leaves']
  }, {}, catalog);
  assert.equal(r2.errorCode, undefined);
  assert.ok(r2.proposal);
  assert.deepEqual(r2.proposal.details.locations.map(p => p.point_id), ['2-3', '3-3']);
  assert.deepEqual(r2.proposal.details.global_detections, ['leaves']);

  // 5c. Valid route + unsupported detection (POINT_DETECTION) preserves route so "那就做落叶检测" works directly
  const s3 = newSession();
  const badDet = await handle(s3, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'explicit', order: 'as_given', points: ['篮球场', '喷泉那面'] }] },
    detections: ['window']
  }, {}, catalog);
  assert.equal(badDet.errorCode, 'POINT_DETECTION');
  assert.equal(s3.taskDraft.slots.route.state, 'filled');
  assert.deepEqual(s3.taskDraft.slots.route.value.materialized_points, ['1-3', '2-3', '3-3']);
  assert.equal(s3.taskDraft.slots.task_detections.state, 'empty');

  const switchedToLeaves = await handle(s3, {
    intent: 'create',
    mode: 'update',
    detections: ['leaves']
  }, {}, catalog);
  assert.equal(switchedToLeaves.errorCode, undefined);
  assert.ok(switchedToLeaves.proposal);
  assert.deepEqual(switchedToLeaves.proposal.details.locations.map(p => p.point_id), ['1-3', '2-3', '3-3']);
  assert.deepEqual(switchedToLeaves.proposal.details.global_detections, ['leaves']);

  // 5d. choose_location preserves task_detections from the triggering turn
  const s4 = newSession();
  const amb = await handle(s4, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'explicit', points: ['门'] }] },
    detections: ['leaves']
  }, {}, catalog);
  assert.equal(amb.errorCode, 'POINT_AMBIGUOUS');
  assert.ok(amb.locationChoice?.id);
  const picked = await handle(s4, {
    intent: 'choose_location',
    id: amb.locationChoice.id,
    pointId: '4-3'
  }, {}, catalog);
  assert.ok(picked.proposal);
  assert.deepEqual(picked.proposal.details.locations.map(p => p.point_id), ['4-3']);
  assert.deepEqual(picked.proposal.details.global_detections, ['leaves']);
});

test('6. Strategy A: point/region name collision disambiguates cleanly, respects suffix hints, and defaults to whole region after 2 follow-ups', async () => {
  const collidingCatalog = structuredClone(catalog);
  collidingCatalog.points.push({
    point_id: '6-3',
    id: '6-3',
    number: '6-3',
    name: '东门广场',
    aliases: ['6-3', '6-3号点'],
    regions: ['东门'],
    region: '东门',
    area: '东门',
    type: '广场',
    coords: null,
    description: '东门广场巡检点',
    capabilities: [],
    detection: '',
    available_on: [],
    status: 'enabled'
  });

  // 6a. Context suffixes bypass collision directly: "东门区域" -> 2 points, "东门点位" / "4-3" -> 1 point
  const regionDirect = await handle(newSession(), {
    intent: 'create', mode: 'new',
    route: { selectors: [{ mode: 'explicit', points: ['东门区域'] }] },
    detections: ['leaves']
  }, {}, collidingCatalog);
  assert.ok(regionDirect.proposal);
  assert.deepEqual(regionDirect.proposal.details.locations.map(p => p.point_id), ['4-3', '6-3']);

  const pointDirect = await handle(newSession(), {
    intent: 'create', mode: 'new',
    route: { selectors: [{ mode: 'explicit', points: ['东门点位'] }] },
    detections: ['leaves']
  }, {}, collidingCatalog);
  assert.ok(pointDirect.proposal);
  assert.deepEqual(pointDirect.proposal.details.locations.map(p => p.point_id), ['4-3']);

  // 6b. Bare "东门" triggers POINT_REGION_AMBIGUOUS with 2 buttons; clicking either resolves immediately with preserved detections
  const sPickRegion = newSession();
  const amb1 = await handle(sPickRegion, {
    intent: 'create', mode: 'new',
    route: { selectors: [{ mode: 'explicit', order: 'as_given', points: ['东门', '喷泉'] }] },
    detections: ['leaves']
  }, {}, collidingCatalog);
  assert.equal(amb1.errorCode, 'POINT_REGION_AMBIGUOUS');
  assert.equal(amb1.slotOptions.length, 2);
  assert.match(amb1.slotOptions[0].label, /整个区域/);
  assert.match(amb1.slotOptions[1].label, /单个点位/);
  const pickedRegion = await handle(sPickRegion, { intent: 'draft_slot', ...amb1.slotOptions[0].action }, {}, collidingCatalog);
  assert.ok(pickedRegion.proposal);
  assert.deepEqual(pickedRegion.proposal.details.locations.map(p => p.point_id), ['4-3', '6-3', '2-3', '3-3']);
  assert.deepEqual(pickedRegion.proposal.details.global_detections, ['leaves']);

  const sPickSingle = newSession();
  const amb2 = await handle(sPickSingle, {
    intent: 'create', mode: 'new',
    route: { selectors: [{ mode: 'explicit', order: 'as_given', points: ['东门', '喷泉'] }] },
    detections: ['leaves']
  }, {}, collidingCatalog);
  const pickedSingle = await handle(sPickSingle, { intent: 'draft_slot', ...amb2.slotOptions[1].action }, {}, collidingCatalog);
  assert.ok(pickedSingle.proposal);
  assert.deepEqual(pickedSingle.proposal.details.locations.map(p => p.point_id), ['4-3', '2-3', '3-3']);
  assert.deepEqual(pickedSingle.proposal.details.global_detections, ['leaves']);

  // 6c. Follow-up convergence: initial ask + 2 follow-ups -> Turn 4 defaults to whole region
  let nextIntent;
  const run = createAgent(collidingCatalog, async () => ({ input: nextIntent }));
  const sConv = newSession();
  nextIntent = {
    intent: 'create', mode: 'new',
    route: { selectors: [{ mode: 'explicit', points: ['东门'] }] },
    detections: ['leaves']
  };
  const c1 = await run({ session: sConv, text: '去东门查落叶', history: [], tools: {} });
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
    illegal_parking: { code: 'illegal_parking', name: '车辆违停', scope: 'global', enabled: true, defaultOn: false }
  };
  dualGlobalCatalog.detections = { ...catalog.detections, illegal_parking: '车辆违停' };

  // 7a. Same-turn multi-global (window + leaves + illegal_parking) -> intercepted with GLOBAL_DETECTION_CONFLICT,
  //     valid route is preserved, and conflict buttons preserve point-level window detection!
  const s1 = newSession();
  const conflict = await handle(s1, {
    intent: 'create',
    mode: 'new',
    route: { selectors: [{ mode: 'all', filters: { area: ['105号楼'] } }] },
    detections: ['window', 'leaves', 'illegal_parking']
  }, {}, dualGlobalCatalog);
  assert.equal(conflict.errorCode, 'GLOBAL_DETECTION_CONFLICT');
  assert.equal(conflict.proposal, undefined);
  assert.match(conflict.text, /仅支持开启 1 项全局检测/);
  assert.equal(s1.taskDraft.slots.route.state, 'filled');
  assert.equal(s1.taskDraft.slots.route.value.materialized_points.length, 6);
  assert.equal(conflict.slotOptions.length, 3);
  const keepLeaves = conflict.slotOptions.find(o => o.label.includes('落叶'));
  const keepParking = conflict.slotOptions.find(o => o.label.includes('车辆违停'));
  assert.ok(keepLeaves);
  assert.ok(keepParking);

  const resolved = await handle(s1, { intent: 'draft_slot', ...keepParking.action }, {}, dualGlobalCatalog);
  assert.equal(resolved.errorCode, undefined);
  assert.ok(resolved.proposal);
  assert.deepEqual(resolved.proposal.details.global_detections, ['illegal_parking']);
  assert.deepEqual(resolved.proposal.details.locations.map(p => p.detections), Array(6).fill(['window']));

  // 7b. Cross-point multi-global ("东门查落叶，北门查车辆违停") -> intercepted with GLOBAL_DETECTION_CONFLICT
  const crossBad = prepareInspection({
    route: {
      selectors: [{
        mode: 'explicit',
        order: 'as_given',
        points: [
          { point: '东门', detection: 'leaves' },
          { point: '北门', detection: 'illegal_parking' }
        ]
      }]
    },
    timing: 'immediate'
  }, dualGlobalCatalog, 'dog-001');
  assert.equal(crossBad.routeError?.code, 'GLOBAL_DETECTION_CONFLICT');
  assert.match(crossBad.text, /仅支持开启 1 项全局检测/);

  // 7c. Single global + point-level detection succeeds cleanly
  const singleOk = prepareInspection({
    route: { selectors: [{ mode: 'all', filters: { area: ['106号楼'] } }] },
    detections: ['window', 'illegal_parking'],
    timing: 'immediate'
  }, dualGlobalCatalog, 'dog-001');
  assert.equal(singleOk.routeError, undefined);
  assert.deepEqual(singleOk.command.global_detections, ['illegal_parking']);
  assert.deepEqual(singleOk.command.points.map(p => p.detections), Array(3).fill(['window']));
});

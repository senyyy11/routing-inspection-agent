import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgent } from '../agent/pipeline.js';
import { catalog } from '../backend/catalog.js';

const session = () => ({ id: 'routing-test', deviceId: 'dog-002', phase: 'draft', draft: {} });
test('structured routing is independent of domain words and neutral unknown preserves state', async () => {
  for (const text of ['给一号狗下发巡检任务', '你好', '任务巡检优先级是什么']) {
    const state = session();
    const run = createAgent(catalog, async () => ({ input: { intent: 'unknown' }, reply: 'untrusted' }));
    const before = structuredClone(state);
    const result = await run({ session: state, text, history: [], tools: {} });
    assert.match(result.text, /你是想查询信息，还是下发任务/);
    assert.equal(result.fallback.originalText, text);
    const {fallback, ...unchanged} = state;
    assert.deepEqual(unchanged,before);
  }
});
test('stop fast path is whole-utterance and records its routing', async () => {
  let interpretations = 0;
  const run = createAgent(catalog, async () => {
    interpretations++;
    return { input: { intent: 'chat' }, reply: '已理解你的说明。' };
  });
  for (const text of ['停下', ' 停下！ ', '先别下发，查一号狗状态', '不要停，继续']) {
    const trace = [];
    await run({ session: session(), text, history: [], tools: {}, trace: (event, detail) => trace.push({event,detail}) });
    assert.equal(trace.some(item => item.detail.source === 'stop_exact'), ['停下',' 停下！ '].includes(text));
  }
  assert.equal(interpretations, 2);
});
test('typed task clarification saves known device and asks only for route', async () => {
  const state = session();
  const run = createAgent(catalog, async () => ({ input: {
    intent: 'clarify', about: 'task', reason: 'missing_slot', slot: 'route',
    known_slots: { target_device: { name: '一号狗' }, skill: 'patrol' }, question: 'untrusted'
  } }));
  const result = await run({ session: state, text: '给一号狗下发巡检任务', history: [], tools: {} });
  assert.match(result.text, /一号狗/);
  assert.doesNotMatch(result.text, /查询|untrusted/);
  assert.equal(state.taskDraft.slots.target_device.value.id, 'dog-001');
  assert.deepEqual(state.taskDraft.missing, ['route', 'task_detections']);
});
test('forced interpretation reuses original wording and user choice', async () => {
  let request;
  const run = createAgent(catalog, async value => { request = value; return { input: {intent:'unknown'} }; });
  await run({ session: session(), text: '下发任务', history: [], tools: {},
    input: { intent:'reinterpret', originalText:'给一号狗下发巡检任务', forced_intent:'submit_task' } });
  assert.equal(request.text,'给一号狗下发巡检任务');
  assert.equal(request.forced_intent,'submit_task');
});

test('partial schedule retains its target, fills route, and replaces a previous single draft', async () => {
  let intent = {intent:'create_schedule',target_device:{name:'一号狗'},mode:'new'};
  const schedules = {
    enabled:true,
    async propose(draft) {
      if (!draft.recurrence.cron) throw Object.assign(new Error('请提供重复执行时间。'),{status:400,incompleteDraft:draft.params});
      return {config:{params:draft.params},details:{device:'一号狗'},deviceId:draft.deviceId};
    }
  };
  const state = session();
  const run = createAgent(catalog,async()=>({input:intent}),schedules);
  let reply = await run({session:state,text:'创建定时任务',tools:{},history:[]});
  assert.equal(state.taskDraft.kind,'schedule');
  assert.equal(state.scheduleDraft.deviceId,'dog-001');
  assert.match(reply.text,/路线/);
  reply = await run({session:state,text:'默认路线1',tools:{},history:[],input:{
    intent:'draft_slot',draft_id:state.taskDraft.draft_id,target_device:'dog-001',slot:'route',value:{selectors:[{mode:'default_route',route_id:'default_1'}]}
  }});
  assert.equal(state.taskDraft.status,'collecting');
  assert.match(reply.text,/检测/);
  reply = await run({session:state,text:'开关窗',tools:{},history:[],input:{
    intent:'draft_slot',draft_id:state.taskDraft.draft_id,target_device:'dog-001',slot:'task_detections',value:['window']
  }});
  assert.equal(state.taskDraft.status,'collecting');
  assert.match(reply.text,/重复执行时间/);
  intent = {intent:'create_schedule',mode:'update',recurrence:{cron:'0 8 * * *'}};
  reply = await run({session:state,text:'每天八点',tools:{},history:[]});
  assert.equal(reply.proposal.deviceId,'dog-001');
  assert.equal(state.taskDraft.status,'awaiting_confirmation');
  intent = {intent:'create',mode:'new'};
  reply = await run({session:state,text:'新建普通任务',tools:{},history:[]});
  assert.equal(state.scheduleDraft,null);
  assert.equal(state.taskDraft.slots.target_device.value.id,'dog-002');
  assert.match(reply.text,/已放弃/);
});

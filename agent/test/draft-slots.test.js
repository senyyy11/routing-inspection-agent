import test from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../agent/draft/workflow.js';
import { catalog } from '../backend/catalog.js';

const route = { selectors: [{ mode: 'default_route', route_id: 'default_1', route_name: '默认路线1' }] };
const sessionFor = deviceId => ({ id: 'chat', deviceId, phase: 'draft', draft: {}, draftVersion: 0 });
for (const conversation of catalog.devices) for (const target of catalog.devices) {
  test(`draft slots preserve ${target.id} in ${conversation.id} conversation`, async () => {
    const session = sessionFor(conversation.id);
    const first = await handle(session, { intent: 'create', target_device: { name: target.name }, skill: 'patrol' }, {}, catalog, 'one');
    assert.equal(session.taskDraft?.slots.target_device.value.id, target.id);
    assert.deepEqual(session.taskDraft.missing, ['route', 'task_detections']);
    assert.match(first.text, new RegExp(target.name));
    assert.equal(first.slotOptions[0].action.target_device, target.id);
    const second = await handle(session, { intent: 'create', mode: 'update', route, detections: ['window'] }, {}, catalog, 'two');
    assert.equal(second.proposal.deviceId, target.id);
    assert.equal(session.taskDraft.status, 'awaiting_confirmation');
    assert.equal(session.draft.timing, 'immediate');
  });
}

test('invalid route preserves valid device, prompts route, and never produces a card', async () => {
  const session = sessionFor('dog-002');
  const reply = await handle(session, { intent: 'create', target_device: { name: '一号狗' },
    route: { selectors: [{ mode: 'explicit', points: ['游泳池'] }] } }, {}, catalog);
  assert.equal(session.taskDraft?.slots.target_device.value.id, 'dog-001');
  assert.equal(session.taskDraft.slots.route.state, 'empty');
  assert.equal(reply.errorCode, 'POINT_NOT_FOUND');
  assert.equal(reply.proposal, undefined);
});

test('mode omission is neutral and new mode discards all old task slots', async () => {
  const session = sessionFor('dog-002');
  await handle(session, { intent: 'create', target_device: { name: '一号狗' }, priority: 'high' }, {}, catalog);
  const before = structuredClone(session);
  const reply = await handle(session, { intent: 'create', route }, {}, catalog);
  assert.equal(reply.fallbackReason, 'draft_mode_missing');
  assert.deepEqual(session, before);
  const fresh = await handle(session, { intent: 'create', mode: 'new' }, {}, catalog);
  assert.match(fresh.text, /已放弃/);
  assert.equal(session.taskDraft.slots.target_device.value.id, 'dog-002');
  assert.equal(session.taskDraft.slots.priority.value, 'normal');
});

test('pronouns require focus while implicit targets never inherit it', async () => {
  for (const [target_device, focus, expected] of [[{ ref: 'focus' }, 'dog-001', 'dog-001'],
    [undefined, 'dog-001', 'dog-002'], [{ ref: 'focus' }, undefined, undefined]]) {
    const session = sessionFor('dog-002');
    await handle(session, { intent: 'create', ...(target_device && { target_device }) }, { queryFocus: focus }, catalog);
    assert.equal(session.taskDraft?.slots.target_device.value?.id, expected);
    if (!expected) assert.equal(session.taskDraft.missing[0], 'target_device');
  }
});

test('valid slot changes invalidate old confirmation even when another slot fails', async () => {
  const session = sessionFor('dog-001');
  await handle(session, { intent: 'create', route, detections: ['window'] }, {}, catalog);
  session.pending = { id: 'card', state: 'proposed', kind: 'submit' };
  const previous = session.pending;
  await handle(session, { intent: 'create', mode: 'update', priority: 'high',
    route: { selectors: [{ mode: 'explicit', points: ['游泳池'] }] } }, {}, catalog);
  assert.equal(previous.state, 'superseded');
  assert.equal(session.taskDraft.slots.priority.value, 'high');
  assert.deepEqual(session.taskDraft.slots.route.value.declared, route);
});

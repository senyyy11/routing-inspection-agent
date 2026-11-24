import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionStore } from '../ui/session-store.js';

test('background replies stay in the original session and unread clears only on entering it', () => {
  const store = createSessionStore();
  store.select('C2');
  store.update('C2', { draft: '尚未发送', area: '南区', scroll: { ranges: [] }, request: { state: 'pending' }, localRequest: true });
  store.select('C1');
  store.update('C1', { draft: '另外一条消息', area: '西区' });
  store.complete('C2', { state: 'completed', client_request_id: 'request-c2' });
  assert.equal(store.isSelected('C1'), true);
  assert.equal(store.get('C2').lifecycle, 'completed_unseen');
  assert.equal(store.get('C1').draft, '另外一条消息');
  store.select('C2');
  assert.equal(store.get('C2').lifecycle, 'idle');
  assert.equal(store.get('C2').draft, '尚未发送');
  assert.equal(store.get('C2').area, '南区');
  assert.deepEqual(store.get('C2').scroll, { ranges: [] });
});

test('new conversation callback keeps its original key bound to the saved ID across navigation', () => {
  const store = createSessionStore();
  store.select('new-C2');
  store.update('new-C2', { draft: '输入', localRequest: true });
  store.bind('new-C2', 'saved-C2');
  store.select('C1');
  store.update('new-C2', { history: { items: [{ text: '后台完成' }] } });
  store.complete('new-C2', { state: 'completed' });
  assert.equal(store.get('saved-C2').history.items[0].text, '后台完成');
  assert.equal(store.get('saved-C2').lifecycle, 'completed_unseen');
  store.select('saved-C2');
  assert.equal(store.isSelected('new-C2'), true);
  store.complete('new-C2', { state: 'failed' });
  assert.equal(store.get('saved-C2').lifecycle, 'failed');
  assert.equal(store.hasActiveRequest(), false);
  store.update('saved-C2', { request: { state: 'pending' } });
  assert.equal(store.hasActiveRequest(), true);
  store.remove('saved-C2');
  assert.equal(store.hasActiveRequest(), false);
  assert.equal(store.get('saved-C2').history.items.length, 0);
});

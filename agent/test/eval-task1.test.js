import assert from 'node:assert/strict';
import test from 'node:test';
import { runTask1Eval } from '../scripts/eval-task1.js';

test('all 48 Task 1 spoken cases pass offline schema validation and workflow execution', async () => {
  const summary = await runTask1Eval({ dryRun: true });
  assert.equal(summary.total, 48);
  assert.deepEqual(summary.failed, []);
  assert.equal(summary.intentAccuracy, 1);
  assert.equal(summary.entityF1, 1);
  assert.equal(summary.passRate, 1);
});

import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createTurnLogger, readTurnLogs } from '../backend/turn-log.js';
import { replayTurn } from '../scripts/turn-replay.js';

test('turn log persists complete JSON records, rotates serial writes, and filters after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tjgd-turn-log-'));
  try {
    const log = createTurnLogger({ TURN_LOG_DIR: directory, TURN_LOG_MAX_BYTES: '1400', TURN_LOG_MAX_FILES: '2' });
    const event = index => ({ event: 'inspection_turn', chatId: 'chat', turnId: String(index), deviceId: 'dog-001', text: '请求' + index, reply: '回复',
      evidence: [
        { event: 'model_metadata', detail: { modelId: 'provider/model', latency_ms: 10 } },
        { event: 'model_output', detail: { content: '{"intent":"unknown"}' } },
        { event: 'model_validation', detail: { valid: true } },
        { event: 'intent_route', detail: { intent: 'unknown' } },
        { event: 'fallback', detail: { reason: 'model_unknown' } },
        { event: 'draft_change', detail: { before: {version:1}, after: {version:1} } }
      ], replaySession: {deviceId:'dog-001',draft:{}}, cardEvents: [] });
    await Promise.all(Array.from({ length: 8 }, (_, index) => log(event(index))));
    await log.flush();
    const files = await readdir(directory);
    assert.ok(files.includes('turns.jsonl'));
    assert.ok(files.includes('turns.1.jsonl'));
    assert.ok(files.length <= 3);
    const records = await readTurnLogs(directory);
    assert.equal(records.at(-1).turn_id, '7');
    assert.equal(records.at(-1).routing.fallback_reason, 'model_unknown');
    assert.equal(records.at(-1).model_call.latency_ms, 10);
    const restarted = createTurnLogger({ TURN_LOG_DIR: directory });
    await restarted(event(8));
    assert.equal((await readTurnLogs(directory, {conversation_id:'chat',turn_id:'8'})).length, 1);
    const replay = await replayTurn(records.at(-1));
    assert.equal(replay.outputs_consumed, 1);
    assert.match(replay.reply.text, /查询信息|你想做什么/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

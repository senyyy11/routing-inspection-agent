import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { parseEvents } from '../ui/stream.js';
import { conversationEvents } from '../backend/events.js';

function response(write = () => true) {
  return Object.assign(new EventEmitter(), {
    headersSent: false, destroyed: false, writableEnded: false,
    writeHead(_status, headers) { this.headersSent = true; this.headers = headers; },
    write,
    end() { this.writableEnded = true; }
  });
}

test('SSE finish without a stage still initializes the response', async () => {
  const res = response();
  await conversationEvents(res, true).finish({ reply: { text: '' } });
  assert.match(res.headers?.['Content-Type'] ?? '', /^text\/event-stream/);
  assert.equal(res.writableEnded, true);
});

test('SSE pauses at backpressure and exits on disconnect', async () => {
  const frames = [];
  const res = response(frame => { frames.push(frame); return false; });
  const pending = conversationEvents(res, true).finish({ reply: { text: '需要拆分成多个片段的输出' } });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(frames.length, 1);
  res.destroyed = true;
  res.emit('close');
  await pending;
  assert.equal(res.listenerCount('drain'), 0);
  assert.equal(res.listenerCount('close'), 0);
});

test('POST SSE parser keeps UTF-8 text and frames across arbitrary chunk boundaries', async () => {
  const bytes = new TextEncoder().encode('event: delta\ndata: {"text":"巡检"}\n\nevent: done\ndata: {}\n\n');
  const body = new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
  const events = [];
  for await (const event of parseEvents(body)) events.push(event);
  assert.deepEqual(events, [
    { type: 'delta', data: { text: '巡检' } },
    { type: 'done', data: {} }
  ]);
});

import { setTimeout as delay } from 'node:timers/promises';

export function conversationEvents(response, enabled) {
  let blocked;
  let streamedAnswer = false;
  const open = () => enabled && !response.destroyed && !response.writableEnded;
  const frame = (type, data) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  function start() {
    if (!open()) return false;
    if (!response.headersSent) response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no'
    });
    return true;
  }
  function write(type, data) {
    if (!response.write(frame(type, data))) {
      blocked = new Promise(resolve => {
        const onDrain = () => settle(true);
        const onClose = () => settle(false);
        const timer = setTimeout(() => {
          settle(false);
          response.destroy();
        }, 5000);
        function settle(drained) {
          clearTimeout(timer);
          response.off('drain', onDrain);
          response.off('close', onClose);
          resolve(drained);
        }
        response.once('drain', onDrain);
        response.once('close', onClose);
      }).finally(() => { blocked = undefined; });
    }
  }
  return {
    stage(text) {
      if (start() && !blocked) write('stage', { text });
    },
    thinkingStep(step) {
      if (step && start() && !blocked) write('thinking_step', step);
    },
    thinkingDelta(text) {
      if (typeof text === 'string' && text && start() && !blocked) write('thinking_delta', { text });
    },
    answerDelta(text) {
      if (typeof text === 'string' && text && start()) {
        streamedAnswer = true;
        if (!blocked) write('answer_delta', { text });
      }
    },
    hasStreamedAnswer: () => streamedAnswer,
    async finish(result) {
      if (!start() || (blocked && !await blocked)) return;
      if (result.reply.dispatch && !result.replayed) {
        write('task_dispatched', result.reply.dispatch);
        if (blocked && !await blocked) return;
      }
      if (result.reply.kind === 'chat') {
        write('model_reply', {});
        if (blocked && !await blocked) return;
      }
      if (!streamedAnswer) {
        const chunkSize = Math.max(6, Math.ceil(result.reply.text.length / 75));
        const chunks = result.reply.text.match(new RegExp(`[\\s\\S]{1,${chunkSize}}`, 'gu')) ?? [];
        for (const chunk of chunks) {
          if (!open()) return;
          write('delta', { text: chunk });
          if (blocked && !await blocked) return;
          await delay(14);
        }
      }
      if (open()) response.end(frame('done', result));
    },
    fail() {
      if (start()) response.end(frame('error', { text: '回复传输中断。请重新打开会话查看记录。' }));
    }
  };
}

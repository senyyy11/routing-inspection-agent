import { randomUUID } from 'node:crypto';

export function requestSettings(env = {}) {
  const number = (key, fallback, max) => {
    if (env[key] == null || env[key] === '') return fallback;
    const value = Number(env[key]);
    if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`${key} 配置无效。`);
    return value;
  };
  return { concurrency: number('REQUEST_CONCURRENCY', 4, 100), timeoutMs: number('REQUEST_TIMEOUT_MS', 60000, 3600000) };
}

export function createRequestManager(store, { concurrency = 4, timeoutMs = 60000 } = {}) {
  const requests = new Map();
  const byChat = new Map();
  const queue = [];
  let running = 0;

  async function persist(record) {
    await store.saveRequest?.(record.chatId, record.id, record.snapshot);
  }
  async function execute(record, occupiesSlot = true) {
    if (occupiesSlot) running++;
    record.snapshot = { ...record.snapshot, state: 'pending', started_at: new Date().toISOString() };
    try {
      await persist(record);
      const result = await record.operation(record.controller.signal);
      const state = record.controller.signal.aborted ? (record.cancelled ? 'cancelled' : 'failed')
        : result.reply?.requestCancelled ? 'cancelled' : result.reply?.requestFailed ? 'failed' : 'completed';
      record.snapshot = { ...record.snapshot, state, finished_at: new Date().toISOString() };
      await persist(record);
      result.session.request = record.snapshot;
      record.resolve(result);
    } catch (error) {
      record.snapshot = { ...record.snapshot, state: record.cancelled ? 'cancelled' : 'failed',
        finished_at: new Date().toISOString(), error: error.message };
      try { await persist(record); } catch { /* Preserve the original operation error. */ }
      record.reject(error);
    } finally {
      clearTimeout(record.timer);
      byChat.delete(record.chatId);
      requests.delete(record.key);
      if (occupiesSlot) running--;
      pump();
    }
  }
  function pump() {
    while (running < concurrency && queue.length) void execute(queue.shift());
  }
  return {
    state: chatId => byChat.get(chatId)?.snapshot,
    has: chatId => byChat.has(chatId),
    drain: () => Promise.allSettled([...requests.values()].map(record => record.promise)),
    async submit(chatId, id, payload, operation, stage) {
      const key = chatId + '/' + id;
      const existing = requests.get(key);
      if (existing) {
        if (existing.payload !== payload) throw Object.assign(new Error('同一请求标识不能用于不同内容。'), { status: 409 });
        return existing.promise;
      }
      if (byChat.has(chatId)) throw Object.assign(new Error('上一条还在处理中。'), { status: 409 });
      const requestId = id ?? randomUUID();
      let resolve, reject;
      const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
      const record = { key, id: requestId, chatId, payload, operation, promise, resolve, reject,
        controller: new AbortController(),
        snapshot: { client_request_id: requestId, state: 'queued', body: JSON.parse(payload), created_at: new Date().toISOString(),
          deadline_at: new Date(Date.now() + timeoutMs).toISOString() } };
      byChat.set(chatId, record);
      requests.set(key, record);
      try {
        await persist(record);
        record.timer = setTimeout(() => {
          record.controller.abort(Object.assign(new Error('请求超时，请重试。'), { code: 'REQUEST_TIMEOUT' }));
          if (queue.includes(record)) {
            queue.splice(queue.indexOf(record), 1);
            void execute(record, false);
          }
        }, timeoutMs);
        stage?.(running >= concurrency ? '排队中' : '正在处理请求');
        queue.push(record);
        pump();
        return promise;
      } catch (error) {
        byChat.delete(chatId);
        requests.delete(key);
        throw error;
      }
    },
    async cancel(chatId, id) {
      const record = byChat.get(chatId);
      if (!record || record.id !== id) return false;
      record.cancelled = true;
      record.controller.abort(Object.assign(new Error('已停止生成。'), { code: 'REQUEST_CANCELLED' }));
      if (queue.includes(record)) {
        queue.splice(queue.indexOf(record), 1);
        void execute(record, false);
      }
      return true;
    }
  };
}

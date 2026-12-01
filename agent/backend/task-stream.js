import pg from 'pg';
import { taskChannel } from './store/task-store.js';

export function listenTaskChanges(connectionString) {
  const chats = new Map();
  let client, retry, closed = false;

  function connect() {
    if (closed || client || retry || !chats.size) return;
    const db = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, query_timeout: 5000, keepAlive: true });
    client = db;
    function lost() {
      if (client !== db || closed) return;
      client = undefined;
      void db.end().catch(() => {});
      retry = setTimeout(() => { retry = undefined; connect(); }, 1000);
      retry.unref();
    }
    db.on('error', lost);
    db.on('end', lost);
    db.on('notification', ({ channel, payload }) => {
      if (channel === taskChannel) for (const wake of chats.get(payload) ?? []) wake();
    });
    void (async () => {
      try {
        await db.connect();
        await db.query(`LISTEN ${taskChannel}`);
        // Catch up after LISTEN is established, including on reconnect.
        if (client === db && !closed) for (const subscribers of chats.values()) for (const wake of subscribers) wake();
      } catch { lost(); }
    })();
  }

  return {
    subscribe(id, wake) {
      if (closed) return () => {};
      if (!chats.has(id)) chats.set(id, new Set());
      chats.get(id).add(wake);
      connect();
      return () => {
        const listeners = chats.get(id);
        listeners?.delete(wake);
        if (!listeners?.size) chats.delete(id);
      };
    },
    async close() {
      closed = true;
      clearTimeout(retry);
      chats.clear();
      await client?.end();
    }
  };
}

const frame = (type, data) => `id: ${data.version}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

export async function serveTaskEvents(res, chatId, store, since) {
  let cursor = typeof since === 'string' && /^\d{1,19}$/.test(since) && BigInt(since) <= 9223372036854775807n
    ? String(BigInt(since)) : null;
  let running = true, dirty = false, timer;
  const unsubscribe = store.subscribeTasks(chatId, wake);
  const done = () => {
    clearInterval(timer);
    unsubscribe();
  };
  res.once('close', done);
  function wake() {
    dirty = true;
    if (!running && !res.destroyed) void pump().catch(error => {
      console.error('Task stream read:', error.code ?? error.name);
      res.destroy();
    });
  }
  async function write(data) {
    if (res.destroyed || res.write(data)) return;
    await new Promise(resolve => {
      const timeout = setTimeout(() => { res.destroy(); settle(); }, 5000);
      function settle() {
        clearTimeout(timeout);
        res.off('drain', settle);
        res.off('close', settle);
        resolve();
      }
      res.once('drain', settle);
      res.once('close', settle);
    });
  }
  async function snapshot(initial) {
    if (initial) {
      await write(frame('task_snapshot', initial));
      cursor = initial.version;
    } else res.end();
  }
  async function pump() {
    running = true;
    try {
      do {
        dirty = false;
        const page = await store.taskEvents(chatId, cursor);
        if (!page) { res.end(); return; }
        if (BigInt(cursor) > BigInt(page.version) || (!page.events.length && cursor !== page.version)
          || (page.events.length && BigInt(page.events[0].version) !== BigInt(cursor) + 1n)) {
          await snapshot(await store.taskSnapshot(chatId));
          continue;
        }
        for (const event of page.events) {
          if (res.destroyed) return;
          if (BigInt(event.version) !== BigInt(cursor) + 1n) {
            await snapshot(await store.taskSnapshot(chatId));
            break;
          }
          await write(frame('task_changed', event));
          cursor = event.version;
        }
        if (BigInt(cursor) < BigInt(page.version)) dirty = true;
      } while (dirty && !res.destroyed && !res.writableEnded);
    } finally { running = false; }
  }

  try {
    const initial = await store.taskSnapshot(chatId);
    if (!initial || res.destroyed) { done(); return false; }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    if (cursor === null) await snapshot(initial);
    await pump();
    if (!res.destroyed && !res.writableEnded) timer = setInterval(() => {
      if (!running && !res.write(': heartbeat\n\n')) res.destroy();
    }, 15000);
    return true;
  } catch (error) {
    done();
    if (res.headersSent) { res.destroy(); return true; }
    throw error;
  }
}

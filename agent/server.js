import { pathToFileURL } from 'node:url';
import { catalog } from './backend/catalog.js';
import { openStore } from './backend/store.js';
import { openDevice } from './backend/device.js';
import { createConversations } from './backend/conversations.js';
import { createHttpServer } from './backend/http.js';
import { createAgent } from './core/agent.js';
import { createInterpreter } from './model/interpret.js';

export async function start(env = process.env) {
  if (!env.DATABASE_URL) throw new Error('请设置 DATABASE_URL，指向本应用使用的 PostgreSQL 数据库。');
  if (env.MODEL_BASE_URL && !env.MODEL_NAME) throw new Error('使用模型时请设置 MODEL_NAME。');
  const store = await openStore(env.DATABASE_URL);
  let device;
  try {
    device = await openDevice(env.MQTT_URL ?? 'mqtt://127.0.0.1:1883');
    const conversations = createConversations({
      store, device: device.call, catalog, runTurn: createAgent(catalog, createInterpreter(catalog, env)),
      mode: env.MODEL_BASE_URL ? 'model' : 'controls',
      modelName: env.MODEL_BASE_URL ? env.MODEL_NAME : null
    });
    let closing;
    const server = createHttpServer(conversations, async () => {
      if (closing || !device.isReady()) return false;
      try {
        await store.ping();
        return !closing && device.isReady();
      } catch { return false; }
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(Number(env.PORT ?? 8080), '127.0.0.1', resolve);
    });
    console.log(`Web http://127.0.0.1:${server.address().port}`);
    async function close() {
      await new Promise(resolve => server.close(resolve));
      await conversations.drain();
      try { await device.close(); }
      finally { await store.close(); }
    }
    return { server, close: () => closing ??= close() };
  } catch (error) {
    await device?.close();
    await store.close();
    throw error;
  }
}

export function closeOnSignal(close) {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => close().catch(error => {
      console.error('Shutdown failed:', error.code ?? error.name);
      process.exitCode = 1;
    }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  closeOnSignal((await start()).close);
}

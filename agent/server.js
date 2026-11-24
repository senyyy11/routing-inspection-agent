import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { catalog as demoCatalog, runtimeCatalog } from './backend/catalog.js';
import { openStore } from './backend/store.js';
import { openDevice } from './backend/device.js';
import { createConversations } from './backend/conversations.js';
import { createHttpServer } from './backend/http.js';
import { createAgent } from './core/agent.js';
import { createInterpreter } from './model/interpret.js';
import { openScheduleStore } from './backend/schedule-store.js';
import { scheduleService } from './backend/schedules.js';
import { scheduleWorker, startScheduleQueue } from './backend/schedule-worker.js';
import { locationThresholds } from './core/location-resolver.js';
import { readPointCatalog } from './backend/point-store.js';
import { deviceQuerySettings } from './backend/device-query-service.js';
import { requestSettings } from './backend/request-manager.js';
import { createTurnLogger } from './backend/turn-log.js';

export async function start(env = process.env, { demo = false } = {}) {
  if (!env.DATABASE_URL) throw new Error('请设置 DATABASE_URL，指向本应用使用的 PostgreSQL 数据库。');
  if (env.MODEL_BASE_URL && !env.MODEL_NAME) throw new Error('使用模型时请设置 MODEL_NAME。');
  if (!env.MQTT_URL) throw new Error('请设置 MQTT_URL，指向实际 Broker 或本地 SSH 转发端口。');
  const catalog = demo ? demoCatalog : runtimeCatalog(env);
  const ca = !demo && env.MQTT_CA_FILE ? await readFile(env.MQTT_CA_FILE) : undefined;
  const store = await openStore(env.DATABASE_URL, { demo, baseCatalog: catalog });
  let device, scheduleStore, stopScheduleQueue;
  try {
    const thresholds = locationThresholds(env);
    const loadCatalog = async db => ({ ...(db ? await readPointCatalog(db, catalog) : await store.pointCatalog()), locationThresholds: thresholds });
    const scheduleEnabled = env.SCHEDULE_DEVICE_PROTOCOL === 'run-id-v1';
    scheduleStore = await openScheduleStore(store.pool);
    const deviceProxy = {
      call: (...args) => device.call(...args),
      isReady: () => device?.isReady() ?? false
    };
    const schedules = scheduleService(scheduleStore, catalog, scheduleEnabled, env.SITE_TIME_ZONE, loadCatalog);
    const worker = scheduleEnabled ? scheduleWorker(scheduleStore, deviceProxy, undefined, loadCatalog) : undefined;
    const conversations = createConversations({
      store, device: deviceProxy.call, catalog, loadCatalog, schedules, runTurn: createAgent(catalog, createInterpreter(catalog, env), schedules),
      mode: env.MODEL_BASE_URL ? 'model' : 'controls',
      modelName: env.MODEL_BASE_URL ? env.MODEL_NAME : null, deviceQueryConfig: deviceQuerySettings(env),
      requestConfig: requestSettings(env), queryLog: createTurnLogger(env)
    });
    device = await openDevice(env.MQTT_URL,
      scheduleEnabled ? (id, event) => { conversations.invalidateDeviceQueries(id); return worker.onResult(id, event); } : undefined,
      env.TASK_DEVICE_PROTOCOL === 'task-id-v1' ? (id, event) => { conversations.invalidateDeviceQueries(id); return store.observeTask(id, event.taskId, event); } : undefined,
      { demo, ca, password: demo ? undefined : env.MQTT_PASSWORD });
    if (scheduleEnabled) {
      stopScheduleQueue = await startScheduleQueue(env.DATABASE_URL, worker);
    }
    let closing;
    const server = createHttpServer(conversations, async () => {
      if (closing || !device.isReady()) return false;
      try {
        await store.ping();
        return !closing && device.isReady();
      } catch { return false; }
    }, schedules);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(Number(env.PORT ?? 8080), '127.0.0.1', resolve);
    });
    console.log(`Web http://127.0.0.1:${server.address().port}`);
    async function close() {
      server.closeTaskStreams();
      await new Promise(resolve => server.close(resolve));
      await conversations.drain();
      try { await stopScheduleQueue?.(); }
      finally { await Promise.all([device.close(), store.close(), scheduleStore.close()]); }
    }
    return { server, close: () => closing ??= close() };
  } catch (error) {
    await stopScheduleQueue?.();
    await device?.close();
    await scheduleStore?.close();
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

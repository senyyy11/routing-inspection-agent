import { pathToFileURL } from 'node:url';
import { catalog } from './backend/catalog.js';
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

export async function start(env = process.env) {
  if (!env.DATABASE_URL) throw new Error('请设置 DATABASE_URL，指向本应用使用的 PostgreSQL 数据库。');
  if (env.MODEL_BASE_URL && !env.MODEL_NAME) throw new Error('使用模型时请设置 MODEL_NAME。');
  const store = await openStore(env.DATABASE_URL);
  let device, scheduleStore, stopScheduleQueue;
  try {
    const thresholds = locationThresholds(env);
    const loadCatalog = async db => ({ ...(db ? await readPointCatalog(db) : await store.pointCatalog()), locationThresholds: thresholds });
    const scheduleEnabled = env.SCHEDULE_DEVICE_PROTOCOL === 'run-id-v1';
    scheduleStore = await openScheduleStore(env.DATABASE_URL);
    let worker, conversations;
    device = await openDevice(env.MQTT_URL ?? 'mqtt://127.0.0.1:1883',
      scheduleEnabled ? (id, event) => { conversations?.invalidateDeviceQueries(id); return worker?.onResult(id, event); } : undefined,
      env.TASK_DEVICE_PROTOCOL === 'task-id-v1' ? (id, event) => { conversations?.invalidateDeviceQueries(id); return store.observeTask(id, event.taskId, event); } : undefined);
    const schedules = scheduleService(scheduleStore, catalog, scheduleEnabled, env.SITE_TIME_ZONE, loadCatalog);
    if (scheduleEnabled) {
      worker = scheduleWorker(scheduleStore, device, undefined, loadCatalog);
      stopScheduleQueue = await startScheduleQueue(env.DATABASE_URL, worker);
    }
    conversations = createConversations({
      store, device: device.call, catalog, loadCatalog, schedules, runTurn: createAgent(catalog, createInterpreter(catalog, env), schedules),
      mode: env.MODEL_BASE_URL ? 'model' : 'controls',
      modelName: env.MODEL_BASE_URL ? env.MODEL_NAME : null, deviceQueryConfig: deviceQuerySettings(env),
      requestConfig: requestSettings(env), queryLog: createTurnLogger(env)
    });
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

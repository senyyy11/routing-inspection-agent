import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { catalog as demoCatalog } from './backend/catalog.js';
import { loadConfig } from './backend/config.js';
import { openStore } from './backend/store/store.js';
import { readPointCatalog } from './backend/store/point-store.js';
import { createPgVectorStore } from './backend/store/vector-store.js';
import { openDemoDevice } from './backend/protocol/demo-adapter.js';
import { openMqttV1Device } from './backend/protocol/mqtt-v1-adapter.js';
import { createChatService } from './backend/chat-service.js';
import { createHttpServer } from './backend/http.js';
import { openScheduleStore } from './backend/schedule/schedule-store.js';
import { scheduleService } from './backend/schedule/schedules.js';
import { scheduleWorker, startScheduleQueue } from './backend/schedule/schedule-worker.js';
import { createMetrics } from './harness/metrics.js';
import { createTurnLogger } from './harness/turn-log.js';
import { createAgent } from './agent/pipeline.js';
import { createSemanticMatcher } from './agent/semantic/matcher.js';
import { createMemoryRecall } from './agent/memory/recall.js';
import { createConversationSummarizer } from './agent/memory/summarizer.js';
import { createContextAssembler } from './agent/memory/context-assembler.js';
import { createInterpreter, createLoopPlanner, createStreamingChat, createSummarizerFn } from './llm/chat-client.js';
import { createEmbeddingClient } from './llm/embedding-client.js';
import { createVoiceClient } from './llm/voice-client.js';
import { createVoiceService } from './backend/voice-service.js';

export async function start(env = process.env, { demo = false } = {}) {
  const config = loadConfig(env, { demo });
  const catalog = demo
    ? demoCatalog
    : { ...demoCatalog, devices: config.gatewayDevices, environment: 'live' };
  const ca = config.mqtt.caFile ? await readFile(config.mqtt.caFile) : undefined;
  const metrics = createMetrics();
  const store = await openStore(config.databaseUrl, { demo, baseCatalog: catalog });
  let device, scheduleStore, stopScheduleQueue;
  try {
    const thresholds = config.pointResolve;
    const loadCatalog = async db => ({ ...(db ? await readPointCatalog(db, catalog) : await store.pointCatalog()), locationThresholds: thresholds });
    const scheduleEnabled = config.protocol.scheduleEnabled;
    scheduleStore = await openScheduleStore(store.pool);
    const deviceProxy = {
      call: (...args) => device.call(...args),
      isReady: () => device?.isReady() ?? false,
      supports: action => device?.supports(action) ?? false
    };
    const schedules = scheduleService(scheduleStore, catalog, scheduleEnabled, config.siteTimeZone, loadCatalog);
    const worker = scheduleEnabled ? scheduleWorker(scheduleStore, deviceProxy, undefined, loadCatalog) : undefined;
    const embeddingClient = createEmbeddingClient(config.embedding, { metrics });
    const vectorStore = createPgVectorStore(store.pool);
    const semanticMatcher = createSemanticMatcher({
      embeddingClient,
      persistence: vectorStore,
      config: config.semantic,
      metrics
    });
    void loadCatalog().then(current => semanticMatcher.syncCatalog(current)).catch(() => {});
    const memoryStore = store.memory;
    const memoryRecall = createMemoryRecall({
      memoryStore,
      embeddingClient,
      persistence: vectorStore,
      config: config.memory,
      metrics
    });
    const summarizeFn = config.model.baseUrl ? createSummarizerFn(config, { metrics }) : undefined;
    const summarizer = createConversationSummarizer({
      memoryStore,
      summarizeFn,
      metrics,
      config: config.memory
    });
    const contextAssembler = createContextAssembler({
      memoryStore,
      memoryRecall,
      config: config.memory
    });
    const loopPlanner = config.model.baseUrl ? createLoopPlanner(config, { metrics }) : undefined;
    const streamingChat = config.model.baseUrl ? createStreamingChat(config, { metrics }) : undefined;
    const conversations = createChatService({
      store,
      device: deviceProxy,
      catalog,
      loadCatalog,
      schedules,
      runTurn: createAgent(catalog, createInterpreter(catalog, config, { metrics }), schedules, {
        semanticMatcher,
        loopPlanner,
        streamingChat,
        agentConfig: config.agent
      }),
      mode: config.model.mode,
      modelName: config.model.modelName,
      deviceQueryConfig: config.deviceQuery,
      requestConfig: config.request,
      queryLog: createTurnLogger(config.turnLog),
      metrics,
      memoryStore,
      memoryRecall,
      summarizer,
      contextAssembler
    });
    const onRunEvent = scheduleEnabled
      ? (id, event) => { conversations.invalidateDeviceQueries(id); return worker.onResult(id, event); }
      : undefined;
    const onTaskEvent = config.protocol.taskEventsEnabled
      ? async (id, event) => {
        conversations.invalidateDeviceQueries(id);
        const jobs = [store.observeTask(id, event.taskId, event)];
        if (worker) jobs.push(worker.onResult(id, event));
        const settled = await Promise.allSettled(jobs);
        const failed = settled.find(item => item.status === 'rejected');
        if (failed) throw failed.reason;
      }
      : undefined;
    device = demo
      ? await openDemoDevice(config.mqtt.url, onRunEvent, onTaskEvent)
      : await openMqttV1Device(config.mqtt.url, onRunEvent, onTaskEvent, { ca, password: config.mqtt.password });
    if (scheduleEnabled) {
      stopScheduleQueue = await startScheduleQueue(config.databaseUrl, worker);
    }
    const voiceClient = createVoiceClient(config.voice, { metrics });
    const voiceService = createVoiceService({
      config: config.voice,
      voiceClient,
      loadCatalog,
      metrics
    });
    let closing;
    const server = createHttpServer(conversations, async () => {
      if (closing || !device.isReady()) return false;
      try {
        await store.ping();
        return !closing && device.isReady();
      } catch { return false; }
    }, schedules, { metrics, devRebuildUi: config.ui.devRebuild, voice: voiceService });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, resolve);
    });
    console.log(`Web http://${config.host}:${server.address().port}`);
    async function close() {
      server.closeTaskStreams();
      await new Promise(resolve => server.close(resolve));
      await conversations.drain();
      try { await stopScheduleQueue?.(); }
      finally { await Promise.all([device.close(), store.close(), scheduleStore.close()]); }
    }
    return { server, close: () => closing ??= close(), metrics, config };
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

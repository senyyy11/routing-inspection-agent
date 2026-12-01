import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import {
  loadConfig,
  parseAgentConfig,
  parseDeviceQueryConfig,
  parseEmbeddingConfig,
  parseGatewayDevices,
  parseMemoryConfig,
  parseModelConfig,
  parseMqttConfig,
  parsePointResolveConfig,
  parsePort,
  parseProtocolConfig,
  parseRequestConfig,
  parseSemanticConfig,
  parseSiteTimeZone,
  parseTurnLogConfig
} from '../backend/config.js';

const minimalValidEnv = {
  DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/tjgd_agent',
  MQTT_URL: 'mqtt://127.0.0.1:1883'
};

test('loadConfig returns all legacy and upgrade defaults with minimal env', () => {
  const cfg = loadConfig(minimalValidEnv);

  assert.equal(cfg.demo, false);
  assert.equal(cfg.databaseUrl, minimalValidEnv.DATABASE_URL);
  assert.equal(cfg.port, 8080);
  assert.equal(cfg.siteTimeZone, 'Asia/Shanghai');

  assert.deepEqual(cfg.model, {
    baseUrl: '',
    name: '',
    apiKey: '',
    mode: 'controls',
    modelName: null
  });
  assert.deepEqual(cfg.mqtt, {
    url: minimalValidEnv.MQTT_URL,
    caFile: undefined,
    password: undefined,
    mode: 'v1'
  });
  assert.deepEqual(cfg.gatewayDevices, []);
  assert.deepEqual(cfg.protocol, {
    task: '',
    schedule: '',
    taskEventsEnabled: false,
    scheduleEnabled: false
  });
  assert.deepEqual(cfg.request, { concurrency: 4, timeoutMs: 60000 });
  assert.deepEqual(cfg.deviceQuery, { timeoutMs: 2000, retries: 1, ttlMs: 2000 });
  assert.deepEqual(cfg.pointResolve, { minimum: 0.66, automatic: 0.9, margin: 0.1 });
  assert.equal(cfg.turnLog.maxBytes, 10 * 1024 * 1024);
  assert.equal(cfg.turnLog.maxFiles, 5);
  assert.equal(cfg.turnLog.includeCatalog, false);
  assert.match(cfg.turnLog.directory, /\.local-run[\\/]+turns$/);

  // Design doc §2.4 new configuration defaults
  assert.deepEqual(cfg.embedding, {
    baseUrl: '',
    model: '',
    apiKey: '',
    timeoutMs: 3000,
    enabled: false
  });
  assert.deepEqual(cfg.semantic, { minScore: 0.55, topK: 4 });
  assert.deepEqual(cfg.agent, { maxSteps: 4, thinking: 'summary' });
  assert.deepEqual(cfg.memory, {
    recentBudgetBytes: 8000,
    summaryTriggerTurns: 6,
    recallTopK: 4
  });
  assert.deepEqual(cfg.ui, { devRebuild: false });
});

test('loadConfig supports demo mode and omits TLS credentials in demo', () => {
  const cfg = loadConfig({
    ...minimalValidEnv,
    MQTT_CA_FILE: '/etc/ssl/ca.crt',
    MQTT_PASSWORD: 'secret'
  }, { demo: true });

  assert.equal(cfg.demo, true);
  assert.equal(cfg.mqtt.mode, 'demo');
  assert.equal(cfg.mqtt.caFile, undefined);
  assert.equal(cfg.mqtt.password, undefined);
});

test('loadConfig parses full custom configuration including all §2.4 options', () => {
  const cfg = loadConfig({
    DATABASE_URL: 'postgresql://app:pw@db.local:5432/live',
    PORT: '0',
    MODEL_BASE_URL: 'https://api.example.com/v1/',
    MODEL_NAME: 'qwen-max',
    MODEL_API_KEY: 'sk-test-123',
    MQTT_URL: 'mqtts://47.93.132.27:8883',
    MQTT_CA_FILE: './tjgd-mqtt-ca.crt',
    MQTT_PASSWORD: 'gw-password',
    GATEWAY_DEVICES: JSON.stringify([{ id: 'dog-001', name: '一号狗' }, { id: 'dog_002', name: '二号狗' }]),
    SITE_TIME_ZONE: 'UTC',
    TASK_DEVICE_PROTOCOL: 'task-id-v1',
    SCHEDULE_DEVICE_PROTOCOL: 'run-id-v1',
    REQUEST_CONCURRENCY: '12',
    REQUEST_TIMEOUT_MS: '90000',
    DEVICE_QUERY_TIMEOUT_MS: '5000',
    DEVICE_QUERY_RETRIES: '3',
    DEVICE_QUERY_CACHE_TTL_MS: '0',
    POINT_RESOLVE_MIN_SCORE: '0.5',
    POINT_RESOLVE_AUTO_SCORE: '0.85',
    POINT_RESOLVE_MARGIN: '0.15',
    TURN_LOG_DIR: './custom-turns',
    TURN_LOG_MAX_BYTES: '2048',
    TURN_LOG_MAX_FILES: '10',
    TURN_LOG_REPLAY: '1',
    EMBEDDING_BASE_URL: 'https://embed.example.com/v1/',
    EMBEDDING_MODEL: 'text-embedding-3-small',
    EMBEDDING_API_KEY: 'emb-key',
    EMBEDDING_TIMEOUT_MS: '5000',
    SEMANTIC_MIN_SCORE: '0.72',
    SEMANTIC_TOP_K: '8',
    AGENT_MAX_STEPS: '6',
    AGENT_THINKING: 'full',
    MEMORY_RECENT_BUDGET_BYTES: '16000',
    MEMORY_SUMMARY_TRIGGER_TURNS: '12',
    MEMORY_RECALL_TOP_K: '7',
    DEV_REBUILD_UI: '1'
  });

  assert.equal(cfg.port, 0);
  assert.equal(cfg.siteTimeZone, 'UTC');
  assert.deepEqual(cfg.model, {
    baseUrl: 'https://api.example.com/v1',
    name: 'qwen-max',
    apiKey: 'sk-test-123',
    mode: 'model',
    modelName: 'qwen-max'
  });
  assert.deepEqual(cfg.mqtt, {
    url: 'mqtts://47.93.132.27:8883',
    caFile: './tjgd-mqtt-ca.crt',
    password: 'gw-password',
    mode: 'v1'
  });
  assert.deepEqual(cfg.gatewayDevices, [
    { id: 'dog-001', name: '一号狗' },
    { id: 'dog_002', name: '二号狗' }
  ]);
  assert.deepEqual(cfg.protocol, {
    task: 'task-id-v1',
    schedule: 'run-id-v1',
    taskEventsEnabled: true,
    scheduleEnabled: true
  });
  assert.deepEqual(cfg.request, { concurrency: 12, timeoutMs: 90000 });
  assert.deepEqual(cfg.deviceQuery, { timeoutMs: 5000, retries: 3, ttlMs: 0 });
  assert.deepEqual(cfg.pointResolve, { minimum: 0.5, automatic: 0.85, margin: 0.15 });
  assert.deepEqual(cfg.turnLog, {
    directory: resolve('./custom-turns'),
    maxBytes: 2048,
    maxFiles: 10,
    includeCatalog: true
  });
  assert.deepEqual(cfg.embedding, {
    baseUrl: 'https://embed.example.com/v1',
    model: 'text-embedding-3-small',
    apiKey: 'emb-key',
    timeoutMs: 5000,
    enabled: true
  });
  assert.deepEqual(cfg.semantic, { minScore: 0.72, topK: 8 });
  assert.deepEqual(cfg.agent, { maxSteps: 6, thinking: 'full' });
  assert.deepEqual(cfg.memory, {
    recentBudgetBytes: 16000,
    summaryTriggerTurns: 12,
    recallTopK: 7
  });
  assert.equal(cfg.ui.devRebuild, true);
});

test('missing or invalid legacy env variables throw clear errors naming the variable', () => {
  assert.throws(() => loadConfig({ MQTT_URL: 'mqtt://127.0.0.1:1883' }), /DATABASE_URL/);
  assert.throws(() => loadConfig({ ...minimalValidEnv, DATABASE_URL: 'http://not-postgres' }), /DATABASE_URL/);
  assert.throws(() => loadConfig({ DATABASE_URL: minimalValidEnv.DATABASE_URL }), /MQTT_URL/);
  assert.throws(() => loadConfig({ ...minimalValidEnv, MQTT_URL: 'http://not-mqtt' }), /MQTT_URL/);

  assert.throws(() => parsePort({ PORT: '-1' }), /PORT/);
  assert.throws(() => parsePort({ PORT: '65536' }), /PORT/);
  assert.throws(() => parsePort({ PORT: 'abc' }), /PORT/);
  assert.throws(() => parsePort({ PORT: '8080.5' }), /PORT/);

  assert.throws(() => parseModelConfig({ MODEL_BASE_URL: 'ftp://bad.host' }), /MODEL_BASE_URL/);
  assert.throws(() => parseModelConfig({ MODEL_BASE_URL: 'https://api.example.com/v1' }), /MODEL_NAME/);

  assert.throws(() => parseGatewayDevices({ GATEWAY_DEVICES: '{not-json' }), /GATEWAY_DEVICES/);
  assert.throws(() => parseGatewayDevices({ GATEWAY_DEVICES: '[{"id":"bad/id","name":"狗"}]' }), /GATEWAY_DEVICES/);
  assert.throws(() => parseGatewayDevices({ GATEWAY_DEVICES: '[{"id":"dog-1","name":"A"},{"id":"dog-1","name":"B"}]' }), /GATEWAY_DEVICES/);
  assert.throws(() => parseGatewayDevices({ GATEWAY_DEVICES: '[{"id":"dog-1","name":"  "}]' }), /GATEWAY_DEVICES/);

  assert.throws(() => parseSiteTimeZone({ SITE_TIME_ZONE: 'Mars/Olympus' }), /SITE_TIME_ZONE/);

  assert.throws(() => parseProtocolConfig({ TASK_DEVICE_PROTOCOL: 'task-id-v2' }), /TASK_DEVICE_PROTOCOL/);
  assert.throws(() => parseProtocolConfig({ SCHEDULE_DEVICE_PROTOCOL: 'run-id-v2' }), /SCHEDULE_DEVICE_PROTOCOL/);

  assert.throws(() => parseRequestConfig({ REQUEST_CONCURRENCY: '0' }), /REQUEST_CONCURRENCY/);
  assert.throws(() => parseRequestConfig({ REQUEST_CONCURRENCY: '101' }), /REQUEST_CONCURRENCY/);
  assert.throws(() => parseRequestConfig({ REQUEST_TIMEOUT_MS: '0' }), /REQUEST_TIMEOUT_MS/);
  assert.throws(() => parseRequestConfig({ REQUEST_TIMEOUT_MS: '3600001' }), /REQUEST_TIMEOUT_MS/);

  assert.throws(() => parseDeviceQueryConfig({ DEVICE_QUERY_TIMEOUT_MS: '99' }), /DEVICE_QUERY_TIMEOUT_MS/);
  assert.throws(() => parseDeviceQueryConfig({ DEVICE_QUERY_TIMEOUT_MS: '10001' }), /DEVICE_QUERY_TIMEOUT_MS/);
  assert.throws(() => parseDeviceQueryConfig({ DEVICE_QUERY_RETRIES: '-1' }), /DEVICE_QUERY_RETRIES/);
  assert.throws(() => parseDeviceQueryConfig({ DEVICE_QUERY_RETRIES: '4' }), /DEVICE_QUERY_RETRIES/);
  assert.throws(() => parseDeviceQueryConfig({ DEVICE_QUERY_CACHE_TTL_MS: '60001' }), /DEVICE_QUERY_CACHE_TTL_MS/);

  assert.throws(() => parsePointResolveConfig({ POINT_RESOLVE_MIN_SCORE: '0' }), /POINT_RESOLVE_MIN_SCORE/);
  assert.throws(() => parsePointResolveConfig({ POINT_RESOLVE_AUTO_SCORE: '1.1' }), /POINT_RESOLVE_AUTO_SCORE/);
  assert.throws(() => parsePointResolveConfig({ POINT_RESOLVE_MARGIN: '0' }), /POINT_RESOLVE_MARGIN/);
  assert.throws(
    () => parsePointResolveConfig({ POINT_RESOLVE_MIN_SCORE: '0.95', POINT_RESOLVE_AUTO_SCORE: '0.9' }),
    /POINT_RESOLVE_MIN_SCORE.*POINT_RESOLVE_AUTO_SCORE/
  );

  assert.throws(() => parseTurnLogConfig({ TURN_LOG_DIR: '   ' }), /TURN_LOG_DIR/);
  assert.throws(() => parseTurnLogConfig({ TURN_LOG_MAX_BYTES: '0' }), /TURN_LOG_MAX_BYTES/);
  assert.throws(() => parseTurnLogConfig({ TURN_LOG_MAX_FILES: '-2' }), /TURN_LOG_MAX_FILES/);
  assert.throws(() => parseTurnLogConfig({ TURN_LOG_REPLAY: 'yes' }), /TURN_LOG_REPLAY/);
});

test('boundary values and invalid §2.4 env variables validate strictly and name the variable', () => {
  // Exact inclusive boundaries pass
  assert.equal(parseEmbeddingConfig({ EMBEDDING_TIMEOUT_MS: '200' }).timeoutMs, 200);
  assert.equal(parseEmbeddingConfig({ EMBEDDING_TIMEOUT_MS: '20000' }).timeoutMs, 20000);
  assert.equal(parseSemanticConfig({ SEMANTIC_MIN_SCORE: '0', SEMANTIC_TOP_K: '1' }).minScore, 0);
  assert.equal(parseSemanticConfig({ SEMANTIC_MIN_SCORE: '1', SEMANTIC_TOP_K: '10' }).topK, 10);
  assert.equal(parseAgentConfig({ AGENT_MAX_STEPS: '1', AGENT_THINKING: 'off' }).maxSteps, 1);
  assert.equal(parseAgentConfig({ AGENT_MAX_STEPS: '8', AGENT_THINKING: 'full' }).thinking, 'full');
  assert.deepEqual(
    parseMemoryConfig({ MEMORY_RECENT_BUDGET_BYTES: '2000', MEMORY_SUMMARY_TRIGGER_TURNS: '2', MEMORY_RECALL_TOP_K: '1' }),
    { recentBudgetBytes: 2000, summaryTriggerTurns: 2, recallTopK: 1 }
  );
  assert.deepEqual(
    parseMemoryConfig({ MEMORY_RECENT_BUDGET_BYTES: '32000', MEMORY_SUMMARY_TRIGGER_TURNS: '50', MEMORY_RECALL_TOP_K: '10' }),
    { recentBudgetBytes: 32000, summaryTriggerTurns: 50, recallTopK: 10 }
  );

  // Out-of-range / invalid values fail with variable name
  assert.throws(() => parseEmbeddingConfig({ EMBEDDING_BASE_URL: 'not-a-url' }), /EMBEDDING_BASE_URL/);
  assert.throws(() => parseEmbeddingConfig({ EMBEDDING_BASE_URL: 'ws://example.com' }), /EMBEDDING_BASE_URL/);
  assert.throws(() => parseEmbeddingConfig({ EMBEDDING_BASE_URL: 'https://embed.local/v1' }), /EMBEDDING_MODEL/);
  assert.throws(() => parseEmbeddingConfig({ EMBEDDING_TIMEOUT_MS: '199' }), /EMBEDDING_TIMEOUT_MS/);
  assert.throws(() => parseEmbeddingConfig({ EMBEDDING_TIMEOUT_MS: '20001' }), /EMBEDDING_TIMEOUT_MS/);

  assert.throws(() => parseSemanticConfig({ SEMANTIC_MIN_SCORE: '-0.01' }), /SEMANTIC_MIN_SCORE/);
  assert.throws(() => parseSemanticConfig({ SEMANTIC_MIN_SCORE: '1.01' }), /SEMANTIC_MIN_SCORE/);
  assert.throws(() => parseSemanticConfig({ SEMANTIC_MIN_SCORE: 'NaN' }), /SEMANTIC_MIN_SCORE/);
  assert.throws(() => parseSemanticConfig({ SEMANTIC_TOP_K: '0' }), /SEMANTIC_TOP_K/);
  assert.throws(() => parseSemanticConfig({ SEMANTIC_TOP_K: '11' }), /SEMANTIC_TOP_K/);
  assert.throws(() => parseSemanticConfig({ SEMANTIC_TOP_K: '2.5' }), /SEMANTIC_TOP_K/);

  assert.throws(() => parseAgentConfig({ AGENT_MAX_STEPS: '0' }), /AGENT_MAX_STEPS/);
  assert.throws(() => parseAgentConfig({ AGENT_MAX_STEPS: '9' }), /AGENT_MAX_STEPS/);
  assert.throws(() => parseAgentConfig({ AGENT_THINKING: 'verbose' }), /AGENT_THINKING/);

  assert.throws(() => parseMemoryConfig({ MEMORY_RECENT_BUDGET_BYTES: '1999' }), /MEMORY_RECENT_BUDGET_BYTES/);
  assert.throws(() => parseMemoryConfig({ MEMORY_RECENT_BUDGET_BYTES: '32001' }), /MEMORY_RECENT_BUDGET_BYTES/);
  assert.throws(() => parseMemoryConfig({ MEMORY_SUMMARY_TRIGGER_TURNS: '1' }), /MEMORY_SUMMARY_TRIGGER_TURNS/);
  assert.throws(() => parseMemoryConfig({ MEMORY_SUMMARY_TRIGGER_TURNS: '51' }), /MEMORY_SUMMARY_TRIGGER_TURNS/);
  assert.throws(() => parseMemoryConfig({ MEMORY_RECALL_TOP_K: '0' }), /MEMORY_RECALL_TOP_K/);
  assert.throws(() => parseMemoryConfig({ MEMORY_RECALL_TOP_K: '11' }), /MEMORY_RECALL_TOP_K/);

  assert.throws(() => parseMqttConfig({ MQTT_URL: 'mqtt://localhost' }, { demo: false }) && loadConfig({
    ...minimalValidEnv,
    AGENT_THINKING: 'invalid'
  }), /AGENT_THINKING/);
});

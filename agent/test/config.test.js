import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import {
  loadConfig,
  parseAgentConfig,
  parseDeviceQueryConfig,
  parseEmbeddingConfig,
  parseGatewayDevices,
  parseHost,
  parseMemoryConfig,
  parseModelConfig,
  parseMqttConfig,
  parsePointResolveConfig,
  parsePort,
  parseProtocolConfig,
  parseRequestConfig,
  parseSemanticConfig,
  parseSiteTimeZone,
  parseTurnLogConfig,
  parseVoiceConfig
} from '../backend/config.js';

const minimalValidEnv = {
  DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/tjgd_agent',
  MQTT_URL: 'mqtt://127.0.0.1:1883'
};

test('loadConfig returns all legacy and upgrade defaults with minimal env', () => {
  const cfg = loadConfig(minimalValidEnv);

  assert.equal(cfg.demo, false);
  assert.equal(cfg.databaseUrl, minimalValidEnv.DATABASE_URL);
  assert.equal(cfg.host, '127.0.0.1');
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
  assert.deepEqual(cfg.voice, {
    enabled: false,
    maxDurationSec: 60,
    asr: {
      enabled: false,
      provider: 'volcengine',
      baseUrl: 'https://openspeech.bytedance.com',
      path: '/api/v3/auc/bigmodel/recognize/flash',
      appId: '',
      accessKey: '',
      resourceId: '',
      apiKey: '',
      model: '',
      timeoutMs: 20000,
      maxBytes: 5242880,
      concurrency: 2,
      mockText: ''
    },
    tts: {
      enabled: false,
      provider: 'volcengine',
      baseUrl: 'https://openspeech.bytedance.com',
      path: '/api/v1/tts',
      appId: '',
      accessKey: '',
      resourceId: '',
      cluster: '',
      apiKey: '',
      model: '',
      voice: '',
      format: 'mp3',
      timeoutMs: 15000,
      maxChars: 400,
      concurrency: 4,
      speed: 1
    }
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

test('parseVoiceConfig handles volcengine auto-enable, credential fallback, mock mode, and explicit flags', () => {
  const unsetOpenAi = parseVoiceConfig({ VOICE_PROVIDER: 'openai-compat' });
  assert.equal(unsetOpenAi.enabled, false);
  assert.equal(unsetOpenAi.asr.enabled, false);
  assert.equal(unsetOpenAi.tts.enabled, false);

  const volcFallback = parseVoiceConfig({
    VOLC_SPEECH_APP_ID: 'volc-app-1',
    VOLC_SPEECH_ACCESS_KEY: 'volc-ak-1'
  });
  assert.equal(volcFallback.enabled, true);
  assert.equal(volcFallback.asr.enabled, true);
  assert.equal(volcFallback.tts.enabled, true);
  assert.equal(volcFallback.asr.provider, 'volcengine');
  assert.equal(volcFallback.tts.provider, 'volcengine');
  assert.equal(volcFallback.asr.appId, 'volc-app-1');
  assert.equal(volcFallback.asr.accessKey, 'volc-ak-1');
  assert.equal(volcFallback.tts.appId, 'volc-app-1');
  assert.equal(volcFallback.tts.accessKey, 'volc-ak-1');
  assert.equal(volcFallback.asr.baseUrl, 'https://openspeech.bytedance.com');
  assert.equal(volcFallback.tts.format, 'mp3');

  const volcCustom = parseVoiceConfig({
    VOICE_APP_ID: 'shared-app',
    VOICE_ACCESS_KEY: 'shared-ak',
    VOLC_SPEECH_APP_ID: 'legacy-app',
    VOICE_ASR_APP_ID: 'asr-app',
    VOICE_TTS_ACCESS_KEY: 'tts-ak',
    VOICE_ASR_RESOURCE_ID: 'volc.bigasr.auc_turbo',
    VOICE_TTS_RESOURCE_ID: 'volc.service_type.10029',
    VOICE_TTS_CLUSTER: 'volcano_tts',
    VOICE_ASR_PATH: 'custom/asr',
    VOICE_TTS_PATH: '/custom/tts'
  });
  assert.equal(volcCustom.asr.appId, 'asr-app');
  assert.equal(volcCustom.asr.accessKey, 'shared-ak');
  assert.equal(volcCustom.tts.appId, 'shared-app');
  assert.equal(volcCustom.tts.accessKey, 'tts-ak');
  assert.equal(volcCustom.asr.resourceId, 'volc.bigasr.auc_turbo');
  assert.equal(volcCustom.tts.resourceId, 'volc.service_type.10029');
  assert.equal(volcCustom.tts.cluster, 'volcano_tts');
  assert.equal(volcCustom.asr.path, '/custom/asr');
  assert.equal(volcCustom.tts.path, '/custom/tts');

  const mockCfg = parseVoiceConfig({
    VOICE_PROVIDER: 'mock',
    VOICE_ASR_MOCK_TEXT: '测试语音指令'
  });
  assert.equal(mockCfg.enabled, true);
  assert.equal(mockCfg.asr.enabled, true);
  assert.equal(mockCfg.tts.enabled, true);
  assert.equal(mockCfg.asr.mockText, '测试语音指令');

  const forcedOffMock = parseVoiceConfig({
    VOICE_PROVIDER: 'mock',
    VOICE_ENABLED: 'false'
  });
  assert.equal(forcedOffMock.enabled, false);
  assert.equal(forcedOffMock.asr.enabled, false);
  assert.equal(forcedOffMock.tts.enabled, false);

  const forcedOffVolc = parseVoiceConfig({
    VOLC_SPEECH_APP_ID: 'a',
    VOLC_SPEECH_ACCESS_KEY: 'b',
    VOICE_ENABLED: '0'
  });
  assert.equal(forcedOffVolc.enabled, false);

  assert.throws(() => parseVoiceConfig({ VOICE_ENABLED: 'true' }), /VOICE_APP_ID|VOLC_SPEECH_APP_ID/);
  assert.throws(() => parseVoiceConfig({ VOICE_APP_ID: 'only-app' }), /VOICE_ACCESS_KEY|VOLC_SPEECH_ACCESS_KEY/);
  assert.throws(() => parseVoiceConfig({ VOICE_ACCESS_KEY: 'only-ak' }), /VOICE_APP_ID|VOLC_SPEECH_APP_ID/);
  assert.throws(() => parseVoiceConfig({ VOICE_ENABLED: 'maybe' }), /VOICE_ENABLED/);
});

test('parseVoiceConfig supports openai-compat, split providers, boundaries, and strict validation', () => {
  const openAiFull = parseVoiceConfig({
    VOICE_PROVIDER: 'openai-compat',
    VOICE_BASE_URL: 'https://voice.example.com/v1/',
    VOICE_API_KEY: 'sk-voice',
    VOICE_ASR_MODEL: 'whisper-1',
    VOICE_TTS_MODEL: 'tts-1',
    VOICE_TTS_VOICE: 'alloy',
    VOICE_TTS_FORMAT: 'wav'
  });
  assert.equal(openAiFull.enabled, true);
  assert.equal(openAiFull.asr.enabled, true);
  assert.equal(openAiFull.tts.enabled, true);
  assert.equal(openAiFull.asr.baseUrl, 'https://voice.example.com/v1');
  assert.equal(openAiFull.tts.baseUrl, 'https://voice.example.com/v1');
  assert.equal(openAiFull.tts.format, 'wav');

  const splitBoth = parseVoiceConfig({
    VOICE_ASR_PROVIDER: 'mock',
    VOICE_TTS_PROVIDER: 'openai-compat',
    VOICE_TTS_BASE_URL: 'https://tts.example.com/v1/',
    VOICE_TTS_API_KEY: 'k-tts',
    VOICE_TTS_MODEL: 'tts-1'
  });
  assert.equal(splitBoth.enabled, true);
  assert.equal(splitBoth.asr.enabled, true);
  assert.equal(splitBoth.tts.enabled, true);
  assert.equal(splitBoth.tts.baseUrl, 'https://tts.example.com/v1');

  const splitAsrOnly = parseVoiceConfig({ VOICE_ASR_PROVIDER: 'mock' });
  assert.equal(splitAsrOnly.enabled, true);
  assert.equal(splitAsrOnly.asr.enabled, true);
  assert.equal(splitAsrOnly.tts.enabled, false);

  const openAiAsrOnly = parseVoiceConfig({
    VOICE_PROVIDER: 'openai-compat',
    VOICE_BASE_URL: 'https://voice.example.com/v1',
    VOICE_API_KEY: 'sk-voice',
    VOICE_ASR_MODEL: 'whisper-1'
  });
  assert.equal(openAiAsrOnly.enabled, true);
  assert.equal(openAiAsrOnly.asr.enabled, true);
  assert.equal(openAiAsrOnly.tts.enabled, false);

  // Missing required openai-compat fields
  assert.throws(
    () => parseVoiceConfig({ VOICE_ENABLED: 'true', VOICE_PROVIDER: 'openai-compat' }),
    /VOICE_ASR_BASE_URL|VOICE_BASE_URL/
  );
  assert.throws(
    () => parseVoiceConfig({ VOICE_PROVIDER: 'openai-compat', VOICE_BASE_URL: 'https://v.example.com/v1' }),
    /VOICE_ASR_API_KEY|VOICE_API_KEY/
  );
  assert.throws(
    () => parseVoiceConfig({ VOICE_PROVIDER: 'openai-compat', VOICE_BASE_URL: 'https://v.example.com/v1', VOICE_API_KEY: 'sk' }),
    /VOICE_ASR_MODEL/
  );
  assert.throws(
    () => parseVoiceConfig({ VOICE_TTS_PROVIDER: 'openai-compat', VOICE_TTS_BASE_URL: 'https://tts.example.com/v1', VOICE_TTS_API_KEY: 'sk' }),
    /VOICE_TTS_MODEL/
  );

  // Inclusive min/max boundaries pass
  const minBounds = parseVoiceConfig({
    VOICE_ASR_TIMEOUT_MS: '2000',
    VOICE_TTS_TIMEOUT_MS: '2000',
    VOICE_ASR_MAX_BYTES: '65536',
    VOICE_TTS_MAX_CHARS: '50',
    VOICE_ASR_CONCURRENCY: '1',
    VOICE_TTS_CONCURRENCY: '1'
  });
  assert.equal(minBounds.asr.timeoutMs, 2000);
  assert.equal(minBounds.tts.timeoutMs, 2000);
  assert.equal(minBounds.asr.maxBytes, 65536);
  assert.equal(minBounds.tts.maxChars, 50);
  assert.equal(minBounds.asr.concurrency, 1);
  assert.equal(minBounds.tts.concurrency, 1);

  const maxBounds = parseVoiceConfig({
    VOICE_ASR_TIMEOUT_MS: '60000',
    VOICE_TTS_TIMEOUT_MS: '60000',
    VOICE_ASR_MAX_BYTES: '20971520',
    VOICE_TTS_MAX_CHARS: '1000',
    VOICE_ASR_CONCURRENCY: '20',
    VOICE_TTS_CONCURRENCY: '40'
  });
  assert.equal(maxBounds.asr.timeoutMs, 60000);
  assert.equal(maxBounds.tts.timeoutMs, 60000);
  assert.equal(maxBounds.asr.maxBytes, 20971520);
  assert.equal(maxBounds.tts.maxChars, 1000);
  assert.equal(maxBounds.asr.concurrency, 20);
  assert.equal(maxBounds.tts.concurrency, 40);

  // Out-of-range & invalid enums/URLs/paths throw even when VOICE_ENABLED=false
  assert.throws(() => parseVoiceConfig({ VOICE_ENABLED: 'false', VOICE_ASR_TIMEOUT_MS: '1999' }), /VOICE_ASR_TIMEOUT_MS/);
  assert.throws(() => parseVoiceConfig({ VOICE_ASR_TIMEOUT_MS: '60001' }), /VOICE_ASR_TIMEOUT_MS/);
  assert.throws(() => parseVoiceConfig({ VOICE_TTS_TIMEOUT_MS: '1999' }), /VOICE_TTS_TIMEOUT_MS/);
  assert.throws(() => parseVoiceConfig({ VOICE_TTS_TIMEOUT_MS: '60001' }), /VOICE_TTS_TIMEOUT_MS/);
  assert.throws(() => parseVoiceConfig({ VOICE_ASR_MAX_BYTES: '65535' }), /VOICE_ASR_MAX_BYTES/);
  assert.throws(() => parseVoiceConfig({ VOICE_ASR_MAX_BYTES: '20971521' }), /VOICE_ASR_MAX_BYTES/);
  assert.throws(() => parseVoiceConfig({ VOICE_TTS_MAX_CHARS: '49' }), /VOICE_TTS_MAX_CHARS/);
  assert.throws(() => parseVoiceConfig({ VOICE_TTS_MAX_CHARS: '1001' }), /VOICE_TTS_MAX_CHARS/);
  assert.throws(() => parseVoiceConfig({ VOICE_ASR_CONCURRENCY: '0' }), /VOICE_ASR_CONCURRENCY/);
  assert.throws(() => parseVoiceConfig({ VOICE_ASR_CONCURRENCY: '21' }), /VOICE_ASR_CONCURRENCY/);
  assert.throws(() => parseVoiceConfig({ VOICE_TTS_CONCURRENCY: '0' }), /VOICE_TTS_CONCURRENCY/);
  assert.throws(() => parseVoiceConfig({ VOICE_TTS_CONCURRENCY: '41' }), /VOICE_TTS_CONCURRENCY/);
  assert.throws(() => parseVoiceConfig({ VOICE_TTS_CONCURRENCY: '1.5' }), /VOICE_TTS_CONCURRENCY/);

  assert.throws(() => parseVoiceConfig({ VOICE_PROVIDER: 'unknown' }), /VOICE_PROVIDER/);
  assert.throws(() => parseVoiceConfig({ VOICE_ASR_PROVIDER: 'bad' }), /VOICE_ASR_PROVIDER/);
  assert.throws(() => parseVoiceConfig({ VOICE_TTS_PROVIDER: 'bad' }), /VOICE_TTS_PROVIDER/);
  assert.throws(() => parseVoiceConfig({ VOICE_TTS_FORMAT: 'ogg' }), /VOICE_TTS_FORMAT/);
  assert.throws(() => parseVoiceConfig({ VOICE_ENABLED: 'false', VOICE_BASE_URL: 'ftp://bad.host' }), /VOICE_BASE_URL/);
  assert.throws(() => parseVoiceConfig({ VOICE_ASR_BASE_URL: 'not-a-url' }), /VOICE_ASR_BASE_URL/);
  assert.throws(() => parseVoiceConfig({ VOICE_TTS_BASE_URL: 'ws://bad.host' }), /VOICE_TTS_BASE_URL/);
  assert.throws(() => parseVoiceConfig({ VOICE_ASR_PATH: 'https://evil.com/steal' }), /VOICE_ASR_PATH/);
  assert.throws(() => parseVoiceConfig({ VOICE_TTS_PATH: '//evil.com/tts' }), /VOICE_TTS_PATH/);
});

test('parseVoiceConfig rejects non-string voice integer env vars and split openai-compat with missing model', () => {
  // Non-string values (boolean, number, array, object, Symbol) must fail naming the exact voice integer env var
  const voiceIntVars = [
    'VOICE_ASR_TIMEOUT_MS',
    'VOICE_TTS_TIMEOUT_MS',
    'VOICE_ASR_MAX_BYTES',
    'VOICE_TTS_MAX_CHARS',
    'VOICE_ASR_CONCURRENCY',
    'VOICE_TTS_CONCURRENCY'
  ];
  const invalidNonStrings = [true, false, 20000, 1, [20000], {}, Symbol('voice')];
  for (const envName of voiceIntVars) {
    for (const badVal of invalidNonStrings) {
      assert.throws(
        () => parseVoiceConfig({ [envName]: badVal }),
        new RegExp(envName),
        `expected ${envName} to reject ${String(badVal)} naming the env var`
      );
    }
  }

  // Legacy parseIntEnv keeps existing behavior for non-voice callers
  assert.equal(parsePort({ PORT: 8080 }), 8080);

  // Split mock/volcengine + openai-compat with shared VOICE_BASE_URL/VOICE_API_KEY and missing model throws
  assert.throws(
    () =>
      parseVoiceConfig({
        VOICE_ASR_PROVIDER: 'mock',
        VOICE_TTS_PROVIDER: 'openai-compat',
        VOICE_BASE_URL: 'https://api.example.com/v1',
        VOICE_API_KEY: 'sk-test'
      }),
    /VOICE_TTS_MODEL/
  );
  assert.throws(
    () =>
      parseVoiceConfig({
        VOICE_TTS_PROVIDER: 'mock',
        VOICE_ASR_PROVIDER: 'openai-compat',
        VOICE_BASE_URL: 'https://api.example.com/v1',
        VOICE_API_KEY: 'sk-test'
      }),
    /VOICE_ASR_MODEL/
  );
  assert.throws(
    () =>
      parseVoiceConfig({
        VOICE_ASR_PROVIDER: 'volcengine',
        VOICE_APP_ID: 'app-1',
        VOICE_ACCESS_KEY: 'ak-1',
        VOICE_TTS_PROVIDER: 'openai-compat',
        VOICE_BASE_URL: 'https://api.example.com/v1',
        VOICE_API_KEY: 'sk-test'
      }),
    /VOICE_TTS_MODEL/
  );

  // Preserved VOICE_ENABLED='false' behavior even when split openai-compat model is missing
  const splitDisabled = parseVoiceConfig({
    VOICE_ENABLED: 'false',
    VOICE_ASR_PROVIDER: 'mock',
    VOICE_TTS_PROVIDER: 'openai-compat',
    VOICE_BASE_URL: 'https://api.example.com/v1',
    VOICE_API_KEY: 'sk-test'
  });
  assert.equal(splitDisabled.enabled, false);
  assert.equal(splitDisabled.asr.enabled, false);
  assert.equal(splitDisabled.tts.enabled, false);
});

test('parseHost defaults to 127.0.0.1, accepts 0.0.0.0, and rejects whitespace', () => {
  assert.equal(parseHost({}), '127.0.0.1');
  assert.equal(parseHost({ HOST: '   ' }), '127.0.0.1');
  assert.equal(parseHost({ HOST: '0.0.0.0' }), '0.0.0.0');
  assert.equal(parseHost({ HOST: ' 0.0.0.0 ' }), '0.0.0.0');
  assert.throws(() => parseHost({ HOST: '127.0.0.1 0.0.0.0' }), /HOST/);
  assert.equal(loadConfig({ ...minimalValidEnv, HOST: '0.0.0.0' }).host, '0.0.0.0');
});

test('parseVoiceConfig supports dashscope explicit model/voice config, split providers, and wav-only validation', () => {
  // DASHSCOPE_API_KEY alone without explicit model names stays silently disabled (no hidden default model)
  const keyOnly = parseVoiceConfig({ DASHSCOPE_API_KEY: 'sk-dash-only' });
  assert.equal(keyOnly.enabled, false);
  assert.equal(keyOnly.asr.enabled, false);
  assert.equal(keyOnly.tts.enabled, false);
  assert.equal(keyOnly.asr.model, '');
  assert.equal(keyOnly.tts.model, '');
  assert.equal(keyOnly.tts.voice, '');

  // Full explicit dashscope config enables both ASR and TTS
  const fullDash = parseVoiceConfig({
    DASHSCOPE_API_KEY: 'sk-dash-auto',
    VOICE_ASR_MODEL: 'qwen3-asr-flash',
    VOICE_TTS_MODEL: 'qwen3-tts-flash',
    VOICE_TTS_VOICE: 'Cherry'
  });
  assert.equal(fullDash.enabled, true);
  assert.equal(fullDash.asr.enabled, true);
  assert.equal(fullDash.tts.enabled, true);
  assert.equal(fullDash.asr.provider, 'dashscope');
  assert.equal(fullDash.tts.provider, 'dashscope');
  assert.equal(fullDash.asr.baseUrl, 'https://dashscope.aliyuncs.com');
  assert.equal(fullDash.tts.baseUrl, 'https://dashscope.aliyuncs.com');
  assert.equal(fullDash.asr.path, '/compatible-mode/v1/chat/completions');
  assert.equal(fullDash.tts.path, '/api/v1/services/aigc/multimodal-generation/generation');
  assert.equal(fullDash.asr.apiKey, 'sk-dash-auto');
  assert.equal(fullDash.tts.apiKey, 'sk-dash-auto');
  assert.equal(fullDash.asr.model, 'qwen3-asr-flash');
  assert.equal(fullDash.tts.model, 'qwen3-tts-flash');
  assert.equal(fullDash.tts.voice, 'Cherry');
  assert.equal(fullDash.tts.format, 'wav');

  // ASR-only dashscope config works cleanly without TTS model
  const dashAsrOnly = parseVoiceConfig({
    VOICE_PROVIDER: 'dashscope',
    DASHSCOPE_API_KEY: 'sk-dash',
    VOICE_ASR_MODEL: 'qwen3-asr-flash'
  });
  assert.equal(dashAsrOnly.enabled, true);
  assert.equal(dashAsrOnly.asr.enabled, true);
  assert.equal(dashAsrOnly.tts.enabled, false);

  // Explicit VOICE_PROVIDER=dashscope without key stays silently disabled unless VOICE_ENABLED=true
  const unsetDash = parseVoiceConfig({ VOICE_PROVIDER: 'dashscope' });
  assert.equal(unsetDash.enabled, false);
  assert.equal(unsetDash.asr.enabled, false);
  assert.equal(unsetDash.tts.enabled, false);
  assert.equal(unsetDash.tts.format, 'wav');

  // Missing required fields throw clear errors
  assert.throws(
    () => parseVoiceConfig({ VOICE_PROVIDER: 'dashscope', VOICE_ENABLED: 'true' }),
    /VOICE_API_KEY|DASHSCOPE_API_KEY/
  );
  assert.throws(
    () => parseVoiceConfig({ VOICE_PROVIDER: 'dashscope', DASHSCOPE_API_KEY: 'sk-dash' }),
    /VOICE_ASR_MODEL|VOICE_TTS_MODEL/
  );
  assert.throws(
    () => parseVoiceConfig({ VOICE_PROVIDER: 'dashscope', DASHSCOPE_API_KEY: 'sk-dash', VOICE_TTS_MODEL: 'qwen3-tts-flash' }),
    /VOICE_TTS_VOICE/
  );

  // Forced off overrides DASHSCOPE_API_KEY + models
  const forcedOffDash = parseVoiceConfig({
    DASHSCOPE_API_KEY: 'sk-dash',
    VOICE_ASR_MODEL: 'qwen3-asr-flash',
    VOICE_ENABLED: 'false'
  });
  assert.equal(forcedOffDash.enabled, false);

  // Custom workspace baseUrl, models, voice, and split provider
  const customDash = parseVoiceConfig({
    VOICE_ASR_PROVIDER: 'dashscope',
    VOICE_TTS_PROVIDER: 'openai-compat',
    VOICE_ASR_BASE_URL: 'https://ws123.cn-beijing.maas.aliyuncs.com/',
    VOICE_ASR_API_KEY: 'sk-asr-dash',
    VOICE_ASR_MODEL: 'qwen3-asr-flash',
    VOICE_TTS_BASE_URL: 'https://openrouter.ai/api/v1/',
    VOICE_TTS_API_KEY: 'sk-or',
    VOICE_TTS_MODEL: 'bytedance-seed/seed-tts-3-0',
    VOICE_TTS_FORMAT: 'mp3'
  });
  assert.equal(customDash.enabled, true);
  assert.equal(customDash.asr.provider, 'dashscope');
  assert.equal(customDash.asr.baseUrl, 'https://ws123.cn-beijing.maas.aliyuncs.com');
  assert.equal(customDash.tts.provider, 'openai-compat');
  assert.equal(customDash.tts.format, 'mp3');

  // DashScope TTS rejects mp3 format explicitly
  assert.throws(
    () => parseVoiceConfig({
      DASHSCOPE_API_KEY: 'sk-dash',
      VOICE_TTS_MODEL: 'qwen3-tts-flash',
      VOICE_TTS_VOICE: 'Cherry',
      VOICE_TTS_FORMAT: 'mp3'
    }),
    /VOICE_TTS_FORMAT/
  );
  assert.equal(
    parseVoiceConfig({
      DASHSCOPE_API_KEY: 'sk-dash',
      VOICE_TTS_MODEL: 'qwen3-tts-flash',
      VOICE_TTS_VOICE: 'Cherry',
      VOICE_TTS_FORMAT: 'wav'
    }).tts.format,
    'wav'
  );
});

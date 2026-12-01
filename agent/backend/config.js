import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_TURN_LOG_DIR = resolve(fileURLToPath(new URL('../.local-run/turns/', import.meta.url)));
const ALLOWED_HTTP_PROTOCOLS = new Set(['http:', 'https:']);
const ALLOWED_MQTT_PROTOCOLS = new Set(['mqtt:', 'mqtts:', 'ws:', 'wss:', 'tcp:', 'ssl:']);
const ALLOWED_DB_PROTOCOLS = new Set(['postgres:', 'postgresql:']);
const ALLOWED_THINKING_MODES = new Set(['off', 'summary', 'full']);
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

function isUnset(value) {
  return value === undefined || value === null || value === '';
}

function readRawString(env, name) {
  const value = env[name];
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error(`${name} 必须是字符串。`);
  return value;
}

export function parseIntEnv(env, name, fallback, min, max) {
  const raw = env[name];
  if (isUnset(raw)) return fallback;
  if (typeof raw === 'string' && !raw.trim()) {
    throw new Error(`${name} 必须是 ${min} 至 ${max} 的整数。`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} 必须是 ${min} 至 ${max} 的整数。`);
  }
  return value;
}

export function parseNumberEnv(env, name, fallback, min, max, { exclusiveMin = false } = {}) {
  const raw = env[name];
  if (isUnset(raw)) return fallback;
  if (typeof raw === 'string' && !raw.trim()) {
    throw new Error(`${name} 必须是 ${min} 至 ${max} 的有效数字。`);
  }
  const value = Number(raw);
  const aboveMin = exclusiveMin ? value > min : value >= min;
  if (!Number.isFinite(value) || !aboveMin || value > max) {
    const range = exclusiveMin ? `大于 ${min} 且不超过 ${max}` : `${min} 至 ${max}`;
    throw new Error(`${name} 必须是${range}的数字。`);
  }
  return value;
}

export function parseUrlEnv(env, name, { required = false, protocols = ALLOWED_HTTP_PROTOCOLS, stripTrailingSlash = false } = {}) {
  const raw = readRawString(env, name).trim();
  if (!raw) {
    if (required) throw new Error(`请设置 ${name}。`);
    return '';
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${name} 必须是有效的 URL。`);
  }
  if (protocols && !protocols.has(parsed.protocol)) {
    throw new Error(`${name} 使用了不支持的协议 ${parsed.protocol}。`);
  }
  return stripTrailingSlash ? raw.replace(/\/+$/, '') : raw;
}

export function parseEnumEnv(env, name, fallback, allowed) {
  const raw = readRawString(env, name).trim();
  if (!raw) return fallback;
  const set = allowed instanceof Set ? allowed : new Set(allowed);
  if (!set.has(raw)) {
    throw new Error(`${name} 必须是以下值之一：${[...set].join(' / ')}。`);
  }
  return raw;
}

export function parseBooleanFlagEnv(env, name, fallback = false) {
  const raw = readRawString(env, name).trim();
  if (!raw) return fallback;
  if (raw === '1' || raw.toLowerCase() === 'true') return true;
  if (raw === '0' || raw.toLowerCase() === 'false') return false;
  throw new Error(`${name} 必须是 0、1、true 或 false。`);
}

export function parsePort(env = {}) {
  return parseIntEnv(env, 'PORT', 8080, 0, 65535);
}

export function parseDatabaseUrl(env = {}) {
  const raw = readRawString(env, 'DATABASE_URL').trim();
  if (!raw) throw new Error('请设置 DATABASE_URL，指向本应用使用的 PostgreSQL 数据库。');
  return parseUrlEnv({ DATABASE_URL: raw }, 'DATABASE_URL', { required: true, protocols: ALLOWED_DB_PROTOCOLS });
}

export function parseSiteTimeZone(env = {}) {
  const raw = readRawString(env, 'SITE_TIME_ZONE').trim();
  const timeZone = raw || 'Asia/Shanghai';
  try {
    new Intl.DateTimeFormat(undefined, { timeZone });
  } catch {
    throw new Error(`SITE_TIME_ZONE 配置无效：${timeZone} 不是有效的 IANA 时区。`);
  }
  return timeZone;
}

export function parseGatewayDevices(env = {}) {
  const raw = env.GATEWAY_DEVICES;
  if (raw === undefined || raw === null || raw === '') return [];
  let devices;
  try {
    devices = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    throw new Error('GATEWAY_DEVICES 必须是 JSON 数组。');
  }
  if (!Array.isArray(devices) || devices.some(device => typeof device?.id !== 'string' || !DEVICE_ID_PATTERN.test(device.id)
    || typeof device.name !== 'string' || !device.name.trim())
    || new Set(devices.map(device => device.id)).size !== devices.length) {
    throw new Error('GATEWAY_DEVICES 中每台设备需要唯一的 id（字母、数字、下划线或短横线）和名称 name。');
  }
  return devices.map(({ id, name }) => ({ id, name: name.trim() }));
}

export function parseModelConfig(env = {}) {
  const baseUrl = parseUrlEnv(env, 'MODEL_BASE_URL', { required: false, protocols: ALLOWED_HTTP_PROTOCOLS, stripTrailingSlash: true });
  const name = readRawString(env, 'MODEL_NAME').trim();
  const apiKey = readRawString(env, 'MODEL_API_KEY').trim();
  if (baseUrl && !name) {
    throw new Error('使用模型时请设置 MODEL_NAME。');
  }
  return {
    baseUrl,
    name,
    apiKey,
    mode: baseUrl ? 'model' : 'controls',
    modelName: baseUrl ? name : null
  };
}

export function parseMqttConfig(env = {}, { demo = false } = {}) {
  const rawUrl = readRawString(env, 'MQTT_URL').trim();
  if (!rawUrl) {
    throw new Error('请设置 MQTT_URL，指向实际 Broker 或本地 SSH 转发端口。');
  }
  const url = parseUrlEnv({ MQTT_URL: rawUrl }, 'MQTT_URL', { required: true, protocols: ALLOWED_MQTT_PROTOCOLS });
  const caFileRaw = readRawString(env, 'MQTT_CA_FILE').trim();
  const passwordRaw = readRawString(env, 'MQTT_PASSWORD');
  return {
    url,
    caFile: !demo && caFileRaw ? caFileRaw : undefined,
    password: !demo && passwordRaw ? passwordRaw : undefined,
    mode: demo ? 'demo' : 'v1'
  };
}

export function parseProtocolConfig(env = {}) {
  const task = parseEnumEnv(env, 'TASK_DEVICE_PROTOCOL', '', ['task-id-v1']);
  const schedule = parseEnumEnv(env, 'SCHEDULE_DEVICE_PROTOCOL', '', ['task-id-v1', 'run-id-v1']);
  return {
    task,
    schedule,
    taskEventsEnabled: task === 'task-id-v1',
    scheduleEnabled: schedule === 'task-id-v1' || schedule === 'run-id-v1'
  };
}

export function parseRequestConfig(env = {}) {
  return {
    concurrency: parseIntEnv(env, 'REQUEST_CONCURRENCY', 4, 1, 100),
    timeoutMs: parseIntEnv(env, 'REQUEST_TIMEOUT_MS', 60000, 1, 3600000)
  };
}

export function parseDeviceQueryConfig(env = {}) {
  return {
    timeoutMs: parseIntEnv(env, 'DEVICE_QUERY_TIMEOUT_MS', 2000, 100, 10000),
    retries: parseIntEnv(env, 'DEVICE_QUERY_RETRIES', 1, 0, 3),
    ttlMs: parseIntEnv(env, 'DEVICE_QUERY_CACHE_TTL_MS', 2000, 0, 60000)
  };
}

export function parsePointResolveConfig(env = {}) {
  const minimum = parseNumberEnv(env, 'POINT_RESOLVE_MIN_SCORE', 0.66, 0, 1, { exclusiveMin: true });
  const automatic = parseNumberEnv(env, 'POINT_RESOLVE_AUTO_SCORE', 0.9, 0, 1, { exclusiveMin: true });
  const margin = parseNumberEnv(env, 'POINT_RESOLVE_MARGIN', 0.1, 0, 1, { exclusiveMin: true });
  if (minimum > automatic) {
    throw new Error('POINT_RESOLVE_MIN_SCORE 不能大于 POINT_RESOLVE_AUTO_SCORE。');
  }
  return { minimum, automatic, margin };
}

export function parseTurnLogConfig(env = {}) {
  const rawDir = env.TURN_LOG_DIR;
  let directory = DEFAULT_TURN_LOG_DIR;
  if (rawDir !== undefined && rawDir !== null && rawDir !== '') {
    if (typeof rawDir !== 'string' || !rawDir.trim()) {
      throw new Error('TURN_LOG_DIR 必须是非空目录路径。');
    }
    directory = resolve(rawDir.trim());
  }
  const maxBytes = parseIntEnv(env, 'TURN_LOG_MAX_BYTES', 10 * 1024 * 1024, 1, Number.MAX_SAFE_INTEGER);
  const maxFiles = parseIntEnv(env, 'TURN_LOG_MAX_FILES', 5, 1, 1000);
  const includeCatalog = parseBooleanFlagEnv(env, 'TURN_LOG_REPLAY', false);
  return { directory, maxBytes, maxFiles, includeCatalog };
}

export function parseEmbeddingConfig(env = {}) {
  const baseUrl = parseUrlEnv(env, 'EMBEDDING_BASE_URL', { required: false, protocols: ALLOWED_HTTP_PROTOCOLS, stripTrailingSlash: true });
  const model = readRawString(env, 'EMBEDDING_MODEL').trim();
  const apiKey = readRawString(env, 'EMBEDDING_API_KEY').trim();
  if (baseUrl && !model) {
    throw new Error('配置 EMBEDDING_BASE_URL 时必须同时设置 EMBEDDING_MODEL。');
  }
  const timeoutMs = parseIntEnv(env, 'EMBEDDING_TIMEOUT_MS', 3000, 200, 20000);
  return {
    baseUrl,
    model,
    apiKey,
    timeoutMs,
    enabled: Boolean(baseUrl)
  };
}

export function parseSemanticConfig(env = {}) {
  return {
    minScore: parseNumberEnv(env, 'SEMANTIC_MIN_SCORE', 0.55, 0, 1),
    topK: parseIntEnv(env, 'SEMANTIC_TOP_K', 4, 1, 10)
  };
}

export function parseAgentConfig(env = {}) {
  return {
    maxSteps: parseIntEnv(env, 'AGENT_MAX_STEPS', 4, 1, 8),
    thinking: parseEnumEnv(env, 'AGENT_THINKING', 'summary', ALLOWED_THINKING_MODES)
  };
}

export function parseMemoryConfig(env = {}) {
  return {
    recentBudgetBytes: parseIntEnv(env, 'MEMORY_RECENT_BUDGET_BYTES', 8000, 2000, 32000),
    summaryTriggerTurns: parseIntEnv(env, 'MEMORY_SUMMARY_TRIGGER_TURNS', 6, 2, 50),
    recallTopK: parseIntEnv(env, 'MEMORY_RECALL_TOP_K', 4, 1, 10)
  };
}

export function loadConfig(env = process.env, { demo = false } = {}) {
  const source = env ?? {};
  const databaseUrl = parseDatabaseUrl(source);
  const port = parsePort(source);
  const model = parseModelConfig(source);
  const mqtt = parseMqttConfig(source, { demo });
  const gatewayDevices = parseGatewayDevices(source);
  const siteTimeZone = parseSiteTimeZone(source);
  const protocol = parseProtocolConfig(source);
  const request = parseRequestConfig(source);
  const deviceQuery = parseDeviceQueryConfig(source);
  const pointResolve = parsePointResolveConfig(source);
  const turnLog = parseTurnLogConfig(source);
  const embedding = parseEmbeddingConfig(source);
  const semantic = parseSemanticConfig(source);
  const agent = parseAgentConfig(source);
  const memory = parseMemoryConfig(source);
  const devRebuildUi = parseBooleanFlagEnv(source, 'DEV_REBUILD_UI', false);

  return {
    demo: Boolean(demo),
    databaseUrl,
    port,
    siteTimeZone,
    model,
    mqtt,
    gatewayDevices,
    protocol,
    request,
    deviceQuery,
    pointResolve,
    turnLog,
    embedding,
    semantic,
    agent,
    memory,
    ui: { devRebuild: devRebuildUi }
  };
}

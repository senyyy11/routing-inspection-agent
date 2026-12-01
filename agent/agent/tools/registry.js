import { safeQueryText } from '../query/readonly-query.js';

export const ALLOWED_PERMISSIONS = Object.freeze(['read', 'draft']);
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_MAX_RESULT_BYTES = 4096;

const SENSITIVE_KEY_PATTERN = /(?:api[_-]?key|password|passwd|secret|token|authorization|cookie|private[_-]?key|raw[_-]?packet|mqtt[_-]?packet)/i;
const MQTT_ENVELOPE_KEYS = new Set(['requestId', 'expiresAt', 'retain', 'qos', 'mqttTopic', 'rawMqtt']);

const SECRET_VALUE_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /(?:password|api[_-]?key|token|secret)\s*[:=]\s*['"]?[^\s'",}]+['"]?/gi,
  /inspection\/(?:v1|demo)\/[A-Za-z0-9_-]+\/(?:requests|replies|task-events|run-events)/g
];

function utf8Bytes(str) {
  return Buffer.byteLength(str, 'utf8');
}

function truncateStringUtf8(str, maxBytes) {
  const text = String(str ?? '');
  if (maxBytes <= 0) return '';
  if (utf8Bytes(text) <= maxBytes) return text;
  const suffix = '…';
  const budget = Math.max(0, maxBytes - utf8Bytes(suffix));
  let out = '';
  let used = 0;
  for (const ch of text) {
    const chBytes = utf8Bytes(ch);
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return out + suffix;
}

export function sanitizeThinkingText(text, identifiers = []) {
  let clean = safeQueryText(String(text ?? ''), identifiers);
  for (const pattern of SECRET_VALUE_PATTERNS) {
    clean = clean.replace(pattern, '[已脱敏]');
  }
  return clean.trim();
}

export function sanitizeToolData(value, depth = 0) {
  if (depth > 8) return '[深度截断]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    let clean = value;
    for (const pattern of SECRET_VALUE_PATTERNS) {
      clean = clean.replace(pattern, '[已脱敏]');
    }
    return clean;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.map(item => sanitizeToolData(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(key) || MQTT_ENVELOPE_KEYS.has(key)) continue;
      out[key] = sanitizeToolData(val, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function truncateToolResult(data, maxResultBytes = DEFAULT_MAX_RESULT_BYTES) {
  const limit = Number.isSafeInteger(maxResultBytes) && maxResultBytes > 0 ? maxResultBytes : DEFAULT_MAX_RESULT_BYTES;
  const serialized = JSON.stringify(data);
  if (serialized === undefined) return { data: null, truncated: false };
  if (utf8Bytes(serialized) <= limit) return { data, truncated: false };

  // Try shrinking arrays inside objects first to preserve valid JSON structure
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const shrunk = structuredClone(data);
    for (const key of Object.keys(shrunk)) {
      if (Array.isArray(shrunk[key]) && shrunk[key].length > 3) {
        shrunk[key] = shrunk[key].slice(0, 3);
      } else if (typeof shrunk[key] === 'string' && utf8Bytes(shrunk[key]) > Math.floor(limit / 2)) {
        shrunk[key] = truncateStringUtf8(shrunk[key], Math.floor(limit / 2));
      }
    }
    if (utf8Bytes(JSON.stringify(shrunk)) <= limit) {
      return { data: { ...shrunk, _truncated: true }, truncated: true };
    }
  } else if (Array.isArray(data)) {
    const kept = [];
    for (const item of data) {
      const candidate = [...kept, item];
      if (utf8Bytes(JSON.stringify(candidate)) > limit - 32) break;
      kept.push(item);
    }
    if (kept.length > 0) {
      return { data: kept, truncated: true };
    }
  }

  const previewBudget = Math.max(64, limit - 48);
  return {
    data: {
      truncated: true,
      preview: truncateStringUtf8(serialized, previewBudget)
    },
    truncated: true
  };
}

function validateInput(input, schema) {
  if (!schema || typeof schema !== 'object') return null;
  if (schema.type === 'object') {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return '工具参数必须是对象。';
    }
    for (const req of schema.required ?? []) {
      if (input[req] === undefined || input[req] === null || input[req] === '') {
        return `缺少必填参数：${req}`;
      }
    }
    for (const [key, rule] of Object.entries(schema.properties ?? {})) {
      const val = input[key];
      if (val === undefined || val === null) continue;
      if (rule.type === 'string') {
        if (typeof val !== 'string') return `参数 ${key} 必须是字符串。`;
        if (rule.maxLength && val.length > rule.maxLength) return `参数 ${key} 超出长度限制。`;
      } else if (rule.type === 'number' || rule.type === 'integer') {
        if (typeof val !== 'number' || !Number.isFinite(val)) return `参数 ${key} 必须是数字。`;
        if (rule.type === 'integer' && !Number.isInteger(val)) return `参数 ${key} 必须是整数。`;
        if (rule.minimum != null && val < rule.minimum) return `参数 ${key} 小于最小值 ${rule.minimum}。`;
        if (rule.maximum != null && val > rule.maximum) return `参数 ${key} 大于最大值 ${rule.maximum}。`;
      } else if (rule.type === 'boolean') {
        if (typeof val !== 'boolean') return `参数 ${key} 必须是布尔值。`;
      } else if (rule.type === 'array') {
        if (!Array.isArray(val)) return `参数 ${key} 必须是数组。`;
      } else if (rule.type === 'object') {
        if (typeof val !== 'object' || Array.isArray(val)) return `参数 ${key} 必须是对象。`;
      }
      if (Array.isArray(rule.enum) && !rule.enum.includes(val)) {
        return `参数 ${key} 必须是 ${rule.enum.join('/')} 之一。`;
      }
    }
  }
  return null;
}

export function createToolRegistry() {
  const tools = new Map();

  function register(tool) {
    if (!tool || typeof tool !== 'object') {
      throw new TypeError('工具定义必须是对象。');
    }
    const {
      name,
      description,
      inputSchema = { type: 'object', properties: {} },
      permission,
      timeoutMs = DEFAULT_TIMEOUT_MS,
      maxResultBytes = DEFAULT_MAX_RESULT_BYTES,
      handler,
      summarizeForUi
    } = tool;

    if (typeof name !== 'string' || !TOOL_NAME_PATTERN.test(name)) {
      throw new Error(`工具名称无效：${String(name)}`);
    }
    if (typeof description !== 'string' || !description.trim()) {
      throw new Error(`工具 ${name} 必须提供 description。`);
    }
    if (!ALLOWED_PERMISSIONS.includes(permission)) {
      throw new Error(`安全拒绝：工具 ${name} 声明了非法权限 "${String(permission)}"，Tool Registry 仅允许 read 或 draft 权限，禁止注册 write 工具。`);
    }
    if (typeof handler !== 'function') {
      throw new Error(`工具 ${name} 必须提供 handler 函数。`);
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 60000) {
      throw new Error(`工具 ${name} 的 timeoutMs 必须在 50–60000 之间。`);
    }
    if (!Number.isSafeInteger(maxResultBytes) || maxResultBytes < 128 || maxResultBytes > 65536) {
      throw new Error(`工具 ${name} 的 maxResultBytes 必须在 128–65536 之间。`);
    }

    tools.set(name, {
      name,
      description: description.trim(),
      inputSchema,
      permission,
      timeoutMs,
      maxResultBytes,
      handler,
      summarizeForUi: typeof summarizeForUi === 'function' ? summarizeForUi : null
    });
    return registry;
  }

  function list() {
    return [...tools.values()].map(({ name, description, inputSchema, permission, timeoutMs, maxResultBytes }) => ({
      name,
      description,
      inputSchema,
      permission,
      timeoutMs,
      maxResultBytes
    }));
  }

  function describeForPrompt() {
    return list().map(({ name, description, inputSchema, permission }) => ({
      name,
      permission,
      description,
      parameters: inputSchema
    }));
  }

  function has(name) {
    return tools.has(name);
  }

  async function execute(name, input = {}, context = {}) {
    const started = Date.now();
    const tool = tools.get(name);
    if (!tool) {
      return {
        ok: false,
        name,
        permission: null,
        data: null,
        summary: `未注册工具 ${sanitizeThinkingText(name)}`,
        truncated: false,
        latencyMs: 0,
        error: 'UNKNOWN_TOOL'
      };
    }

    const externalSignal = context?.signal;
    if (externalSignal?.aborted) {
      return {
        ok: false,
        name,
        permission: tool.permission,
        data: null,
        summary: '工具调用已取消',
        truncated: false,
        latencyMs: 0,
        error: 'ABORTED',
        aborted: true
      };
    }

    const validationError = validateInput(input, tool.inputSchema);
    if (validationError) {
      return {
        ok: false,
        name,
        permission: tool.permission,
        data: null,
        summary: sanitizeThinkingText(validationError, context.identifiers),
        truncated: false,
        latencyMs: Date.now() - started,
        error: 'INVALID_INPUT'
      };
    }

    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      timeoutController.abort(Object.assign(new Error(`工具 ${name} 执行超时（${tool.timeoutMs}ms）。`), { code: 'TOOL_TIMEOUT' }));
    }, tool.timeoutMs);
    const combinedSignal = externalSignal
      ? AbortSignal.any([externalSignal, timeoutController.signal])
      : timeoutController.signal;

    let raw;
    try {
      const deadlinePromise = new Promise((_, reject) => {
        combinedSignal.addEventListener('abort', () => reject(combinedSignal.reason ?? new Error('ABORTED')), { once: true });
      });
      raw = await Promise.race([
        Promise.resolve().then(() => tool.handler(input, { ...context, signal: combinedSignal })),
        deadlinePromise
      ]);
    } catch (error) {
      clearTimeout(timer);
      const latencyMs = Date.now() - started;
      const aborted = Boolean(externalSignal?.aborted);
      const timedOut = Boolean(!aborted && (timeoutController.signal.aborted || error?.code === 'TOOL_TIMEOUT'));
      return {
        ok: false,
        name,
        permission: tool.permission,
        data: null,
        summary: aborted ? '工具调用已取消' : timedOut ? `工具 ${name} 执行超时` : `工具 ${name} 执行失败`,
        truncated: false,
        latencyMs,
        error: aborted ? 'ABORTED' : timedOut ? 'TOOL_TIMEOUT' : (error?.code ?? 'TOOL_ERROR'),
        aborted
      };
    } finally {
      clearTimeout(timer);
    }

    const sanitized = sanitizeToolData(raw);
    const { data, truncated } = truncateToolResult(sanitized, tool.maxResultBytes);
    const rawSummary = tool.summarizeForUi ? tool.summarizeForUi(input, data) : `${tool.description}完成`;
    const summary = sanitizeThinkingText(rawSummary, context.identifiers);

    return {
      ok: true,
      name,
      permission: tool.permission,
      data,
      summary,
      truncated,
      latencyMs: Date.now() - started
    };
  }

  const registry = {
    register,
    list,
    describeForPrompt,
    has,
    execute
  };

  return registry;
}

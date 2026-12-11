import { randomUUID } from 'node:crypto';

const VOICE_ERROR_STATUS = Object.freeze({
  VOICE_DISABLED: 503,
  VOICE_BUSY: 429,
  VOICE_AUDIO_TOO_LARGE: 413,
  VOICE_INVALID_INPUT: 400,
  VOICE_TIMEOUT: 504,
  VOICE_UPSTREAM_AUTH: 502,
  VOICE_UPSTREAM_RATE_LIMIT: 429,
  VOICE_UPSTREAM_ERROR: 502
});

const VOICE_ERROR_DEFAULT_MESSAGE = Object.freeze({
  VOICE_DISABLED: '未启用语音功能。',
  VOICE_BUSY: '当前语音请求较多，请稍后重试。',
  VOICE_AUDIO_TOO_LARGE: '录音文件过大，请分段表述后重试。',
  VOICE_INVALID_INPUT: '音频格式不受支持或播报文本为空。',
  VOICE_TIMEOUT: '语音服务响应超时，请重试。',
  VOICE_UPSTREAM_AUTH: '语音服务鉴权失败，请检查后端密钥配置。',
  VOICE_UPSTREAM_RATE_LIMIT: '语音服务请求频繁，请稍后重试。',
  VOICE_UPSTREAM_ERROR: '语音服务暂不可用。'
});

const VOLC_SUCCESS_CODES = new Set(['20000000', '3000', '0']);
const VOLC_AUTH_CODES = new Set(['45000010', '45000011', '45000012', '401', '403', '40100000', '40300000', '3010', '3011']);
const VOLC_RATE_LIMIT_CODES = new Set(['429', '45000029', '45000292', '55000029', '42900000', '3003', '3005']);

export class VoiceError extends Error {
  constructor(code, message, status = VOICE_ERROR_STATUS[code] ?? 500) {
    super(message || VOICE_ERROR_DEFAULT_MESSAGE[code] || '语音服务暂不可用。');
    this.name = 'VoiceError';
    this.code = code;
    this.status = status;
  }
}

function parseIpv4Bytes(host) {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
  const parts = host.split('.');
  const bytes = new Array(4);
  for (let i = 0; i < 4; i++) {
    const n = Number(parts[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    bytes[i] = n;
  }
  return bytes;
}

function isDisallowedIpv4(bytes) {
  const [a, b, c] = bytes;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF protocol / TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return false;
}

function parseIpv6Words(rawHost) {
  if (!rawHost || typeof rawHost !== 'string') return null;
  let host = rawHost.toLowerCase();
  if (host.includes('%')) return null;

  const doubleColonParts = host.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (segment, allowTrailingIpv4) => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const words = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token) return null;
      if (allowTrailingIpv4 && i === tokens.length - 1 && token.includes('.')) {
        const ipv4 = parseIpv4Bytes(token);
        if (!ipv4) return null;
        words.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        words.push(parseInt(token, 16));
      }
    }
    return words;
  };

  if (doubleColonParts.length === 2) {
    const left = parseSegment(doubleColonParts[0], false);
    const right = parseSegment(doubleColonParts[1], true);
    if (!left || !right) return null;
    const fill = 8 - (left.length + right.length);
    if (fill < 1) return null;
    return [...left, ...new Array(fill).fill(0), ...right];
  }

  const words = parseSegment(host, true);
  if (!words || words.length !== 8) return null;
  return words;
}

function isDisallowedIpv6(rawHost) {
  const words = parseIpv6Words(rawHost);
  if (!words) return true; // Fail closed on malformed IPv6

  // :: (unspecified) and ::1 (loopback)
  const firstSevenZero = words.slice(0, 7).every(w => w === 0);
  if (firstSevenZero && (words[7] === 0 || words[7] === 1)) return true;

  // ULA fc00::/7
  if ((words[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((words[0] & 0xffc0) === 0xfe80) return true;
  // Site-local fec0::/10
  if ((words[0] & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((words[0] & 0xff00) === 0xff00) return true;
  // Documentation 2001:db8::/32
  if (words[0] === 0x2001 && words[1] === 0x0db8) return true;
  // Teredo 2001::/32
  if (words[0] === 0x2001 && words[1] === 0) return true;
  // Discard 100::/64
  if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) return true;

  // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96
  const firstFiveZero = words.slice(0, 5).every(w => w === 0);
  if (firstFiveZero && (words[5] === 0xffff || words[5] === 0)) {
    const ipv4 = [words[6] >> 8, words[6] & 0xff, words[7] >> 8, words[7] & 0xff];
    if (isDisallowedIpv4(ipv4)) return true;
  }

  // RFC 2765 IPv4-translated ::ffff:0:0:0/96
  if (words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0xffff && words[5] === 0) {
    const ipv4 = [words[6] >> 8, words[6] & 0xff, words[7] >> 8, words[7] & 0xff];
    if (isDisallowedIpv4(ipv4)) return true;
  }

  // NAT64 64:ff9b::/96
  if (words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) {
    const ipv4 = [words[6] >> 8, words[6] & 0xff, words[7] >> 8, words[7] & 0xff];
    if (isDisallowedIpv4(ipv4)) return true;
  }

  // Local-use NAT64 64:ff9b:1::/48 (RFC 8215)
  if (words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 0x0001) {
    return true;
  }

  // 6to4 2002::/16
  if (words[0] === 0x2002) {
    const ipv4 = [words[1] >> 8, words[1] & 0xff, words[2] >> 8, words[2] & 0xff];
    if (isDisallowedIpv4(ipv4)) return true;
  }

  return false;
}

function normalizeHost(rawHostname) {
  if (!rawHostname || typeof rawHostname !== 'string') return { host: '', isIpv6Literal: false };
  let host = rawHostname.toLowerCase();
  if (host.includes('%')) return { host: '', isIpv6Literal: true };
  const isIpv6Literal = host.startsWith('[') && host.endsWith(']');
  if (isIpv6Literal) host = host.slice(1, -1);
  host = host.replace(/\.+$/, '');
  return { host, isIpv6Literal: isIpv6Literal || host.includes(':') };
}

function isSafePublicHost(rawHostname) {
  const { host, isIpv6Literal } = normalizeHost(rawHostname);
  if (!host) return false;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa')
  ) {
    return false;
  }
  if (isIpv6Literal) {
    return !isDisallowedIpv6(host);
  }
  const ipv4 = parseIpv4Bytes(host);
  if (ipv4) {
    return !isDisallowedIpv4(ipv4);
  }
  return true;
}

function effectivePort(url) {
  if (url.port) return url.port;
  return url.protocol === 'https:' ? '443' : '80';
}

export function isAllowedAudioDownloadUrl(rawUrl, allowedBaseUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;

  const { host } = normalizeHost(parsed.hostname);
  if (!host || !isSafePublicHost(parsed.hostname)) return false;

  const allowEntries = Array.isArray(allowedBaseUrl) ? allowedBaseUrl : [allowedBaseUrl];
  for (const entry of allowEntries) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;

    if (trimmed.includes('://')) {
      let allowed;
      try {
        allowed = new URL(trimmed);
      } catch {
        continue;
      }
      if (allowed.protocol !== 'http:' && allowed.protocol !== 'https:') continue;
      if (allowed.username !== '' || allowed.password !== '') continue;
      if (parsed.protocol !== allowed.protocol) continue;
      const { host: allowedHost } = normalizeHost(allowed.hostname);
      if (!allowedHost || !isSafePublicHost(allowed.hostname)) continue;
      if (host !== allowedHost) continue;
      if (allowed.port && parsed.port !== allowed.port) continue;
      if (!allowed.port && parsed.port && effectivePort(parsed) !== effectivePort(allowed)) continue;
      return true;
    }

    if (trimmed.startsWith('*.')) {
      const suffix = trimmed.slice(2).toLowerCase().replace(/\.+$/, '');
      if (!suffix || !isSafePublicHost(suffix)) continue;
      if (host === suffix || host.endsWith(`.${suffix}`)) return true;
      continue;
    }

    const { host: allowedHost } = normalizeHost(trimmed);
    if (!allowedHost || !isSafePublicHost(trimmed)) continue;
    if (host === allowedHost) return true;
  }

  return false;
}

function joinUrl(baseUrl, path) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!path) return base;
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${base}${cleanPath}`;
}

function composeSignal(externalSignal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = externalSignal ? AbortSignal.any([externalSignal, timeoutSignal]) : timeoutSignal;
  return { signal, timeoutSignal };
}

function cancelResponseBody(response) {
  void response?.body?.cancel?.().catch(() => {});
}

async function parseResponseJson(response) {
  try {
    return await response.json();
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw error;
    }
    return null;
  }
}

function readOptionalContentType(response) {
  const raw = response?.headers?.get?.('content-type');
  if (typeof raw !== 'string') return '';
  return raw.split(';')[0].trim().toLowerCase();
}

function isAllowedAudioContentType(contentType) {
  if (!contentType) return true;
  return contentType.startsWith('audio/') || contentType === 'application/octet-stream';
}

function mapHttpStatusToVoiceError(status) {
  if (status === 401 || status === 403) {
    return new VoiceError('VOICE_UPSTREAM_AUTH', VOICE_ERROR_DEFAULT_MESSAGE.VOICE_UPSTREAM_AUTH, 502);
  }
  if (status === 429) {
    return new VoiceError('VOICE_UPSTREAM_RATE_LIMIT', VOICE_ERROR_DEFAULT_MESSAGE.VOICE_UPSTREAM_RATE_LIMIT, 429);
  }
  if (status >= 300 && status < 400) {
    return new VoiceError('VOICE_UPSTREAM_ERROR', '语音服务不允许重定向响应。', 502);
  }
  return new VoiceError('VOICE_UPSTREAM_ERROR', VOICE_ERROR_DEFAULT_MESSAGE.VOICE_UPSTREAM_ERROR, 502);
}

function mapVolcStatusCode(statusCode, statusMessage = '') {
  const codeStr = String(statusCode ?? '').trim();
  const msg = String(statusMessage ?? '');
  if (VOLC_AUTH_CODES.has(codeStr) || /auth|unauth|forbidden|invalid.*(?:key|token|app)|permission|access.*denied/i.test(msg)) {
    return new VoiceError('VOICE_UPSTREAM_AUTH', VOICE_ERROR_DEFAULT_MESSAGE.VOICE_UPSTREAM_AUTH, 502);
  }
  if (VOLC_RATE_LIMIT_CODES.has(codeStr) || /rate.?limit|too.?many|quota|qps|concurren/i.test(msg)) {
    return new VoiceError('VOICE_UPSTREAM_RATE_LIMIT', VOICE_ERROR_DEFAULT_MESSAGE.VOICE_UPSTREAM_RATE_LIMIT, 429);
  }
  return new VoiceError('VOICE_UPSTREAM_ERROR', VOICE_ERROR_DEFAULT_MESSAGE.VOICE_UPSTREAM_ERROR, 502);
}

function mapDashScopeError(code, message = '') {
  const codeStr = String(code ?? '').trim();
  const msg = String(message ?? '');
  if (/invalid.?api.?key|access.?denied|unauth|forbidden|arrearage/i.test(codeStr)
    || /invalid.?api.?key|access.?denied|unauth|forbidden|arrearage/i.test(msg)) {
    return new VoiceError('VOICE_UPSTREAM_AUTH', VOICE_ERROR_DEFAULT_MESSAGE.VOICE_UPSTREAM_AUTH, 502);
  }
  if (/throttl|rate.?limit|quota|too.?many|limit.?request/i.test(codeStr)
    || /throttl|rate.?limit|quota|too.?many/i.test(msg)) {
    return new VoiceError('VOICE_UPSTREAM_RATE_LIMIT', VOICE_ERROR_DEFAULT_MESSAGE.VOICE_UPSTREAM_RATE_LIMIT, 429);
  }
  return new VoiceError('VOICE_UPSTREAM_ERROR', VOICE_ERROR_DEFAULT_MESSAGE.VOICE_UPSTREAM_ERROR, 502);
}

function extractDashScopeAsrText(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content
      .map(item => (typeof item === 'string' ? item : (typeof item?.text === 'string' ? item.text : '')))
      .filter(Boolean);
    if (parts.length > 0) return parts.join('');
  }
  return undefined;
}

function checkDashScopePayloadError(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (payload.error && typeof payload.error === 'object') {
    throw mapDashScopeError(payload.error.code ?? payload.error.type, payload.error.message ?? '');
  }
  if (typeof payload.code === 'string' && payload.code.trim()) {
    throw mapDashScopeError(payload.code, payload.message ?? '');
  }
}

function cleanMimeType(mimeType) {
  return String(mimeType ?? 'audio/wav').split(';')[0].trim().toLowerCase();
}

function mimeToExt(mimeType) {
  const clean = cleanMimeType(mimeType);
  if (clean === 'audio/wav' || clean === 'audio/wave' || clean === 'audio/x-wav') return 'wav';
  if (clean === 'audio/mpeg' || clean === 'audio/mp3') return 'mp3';
  if (clean === 'audio/webm') return 'webm';
  if (clean === 'audio/ogg') return 'ogg';
  return 'wav';
}

function contentTypeForFormat(format) {
  return format === 'wav' ? 'audio/wav' : 'audio/mpeg';
}

function normalizeAudioBuffer(audioBuffer) {
  if (Buffer.isBuffer(audioBuffer)) return audioBuffer;
  if (audioBuffer instanceof ArrayBuffer) return Buffer.from(audioBuffer);
  if (ArrayBuffer.isView(audioBuffer)) {
    return Buffer.from(audioBuffer.buffer, audioBuffer.byteOffset, audioBuffer.byteLength);
  }
  return null;
}

function createMockWavBuffer({ sampleRate = 16000, durationMs = 150, frequencyHz = 523.25 } = {}) {
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);

  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // AudioFormat = PCM
  buf.writeUInt16LE(1, 22); // NumChannels = 1
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // ByteRate
  buf.writeUInt16LE(2, 32); // BlockAlign
  buf.writeUInt16LE(16, 34); // BitsPerSample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  const fadeSamples = Math.max(1, Math.floor(numSamples * 0.15));
  for (let i = 0; i < numSamples; i++) {
    let envelope = 1;
    if (i < fadeSamples) envelope = i / fadeSamples;
    else if (i > numSamples - fadeSamples) envelope = (numSamples - i) / fadeSamples;
    const sample = Math.round(0.1 * 32767 * envelope * Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate));
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

function extractVolcAsrText(payload) {
  if (!payload || typeof payload !== 'object') return undefined;
  if (typeof payload.result?.text === 'string') return payload.result.text;
  if (typeof payload.text === 'string') return payload.text;
  if (typeof payload.resp?.text === 'string') return payload.resp.text;
  if (typeof payload.data?.text === 'string') return payload.data.text;
  if (Array.isArray(payload.result) && typeof payload.result[0]?.text === 'string') {
    return payload.result[0].text;
  }
  return undefined;
}

function buildVolcHeaders(cfg, requestId, { useV1Bearer = false } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    'X-Api-Request-Id': requestId
  };
  if (cfg.appId) headers['X-Api-App-Key'] = cfg.appId;
  if (cfg.accessKey) headers['X-Api-Access-Key'] = cfg.accessKey;
  if (cfg.resourceId) headers['X-Api-Resource-Id'] = cfg.resourceId;
  if (useV1Bearer && cfg.accessKey) {
    headers.Authorization = `Bearer;${cfg.accessKey}`;
  } else if (cfg.apiKey && !cfg.accessKey) {
    headers.Authorization = `Bearer ${cfg.apiKey}`;
  }
  return headers;
}

function checkVolcApiStatusHeader(response) {
  const statusCode = response.headers?.get?.('x-api-status-code');
  if (statusCode !== null && statusCode !== undefined && String(statusCode).trim() !== '' && !VOLC_SUCCESS_CODES.has(String(statusCode).trim())) {
    const statusMessage = response.headers?.get?.('x-api-message') ?? '';
    cancelResponseBody(response);
    throw mapVolcStatusCode(statusCode, statusMessage);
  }
}

function checkVolcPayloadCode(payload) {
  const code = payload?.header?.code ?? payload?.code;
  if (code !== undefined && code !== null && !VOLC_SUCCESS_CODES.has(String(code).trim())) {
    const msg = payload?.header?.message ?? payload?.message ?? '';
    throw mapVolcStatusCode(code, msg);
  }
}

export function createVoiceClient(voiceConfig = {}, { fetch: fetchImpl = globalThis.fetch, metrics } = {}) {
  const doFetch = fetchImpl ?? globalThis.fetch;
  const asrCfg = voiceConfig?.asr ?? {};
  const ttsCfg = voiceConfig?.tts ?? {};

  function isAsrEnabled() {
    return Boolean(voiceConfig?.enabled && asrCfg.enabled);
  }

  function isTtsEnabled() {
    return Boolean(voiceConfig?.enabled && ttsCfg.enabled);
  }

  async function transcribe({ audioBuffer, mimeType = 'audio/wav', hotwordPrompt = '', signal: externalSignal } = {}) {
    if (!isAsrEnabled()) {
      throw new VoiceError('VOICE_DISABLED', '当前未启用语音识别功能。', 503);
    }

    const buf = normalizeAudioBuffer(audioBuffer);
    if (!buf || buf.length === 0) {
      throw new VoiceError('VOICE_INVALID_INPUT', '音频内容为空或格式无效。', 400);
    }
    if (asrCfg.maxBytes && buf.length > asrCfg.maxBytes) {
      throw new VoiceError('VOICE_AUDIO_TOO_LARGE', VOICE_ERROR_DEFAULT_MESSAGE.VOICE_AUDIO_TOO_LARGE, 413);
    }
    if (externalSignal?.aborted) {
      throw externalSignal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    const started = Date.now();
    const provider = asrCfg.provider || 'volcengine';
    const model = asrCfg.model || '';
    const cleanMime = cleanMimeType(mimeType);
    const trimmedHotword = typeof hotwordPrompt === 'string' ? hotwordPrompt.trim() : '';
    const { signal, timeoutSignal } = composeSignal(externalSignal, asrCfg.timeoutMs ?? 20000);

    try {
      if (provider === 'mock') {
        const configuredMock = typeof asrCfg.mockText === 'string' ? asrCfg.mockText.trim() : '';
        const text = configuredMock || '查看设备状态';
        const latencyMs = Date.now() - started;
        metrics?.recordVoiceAsr({ latencyMs, ok: true, provider });
        return { text, latencyMs, provider, model: model || 'mock-asr' };
      }

      if (provider === 'openai-compat') {
        const form = new FormData();
        form.append('file', new Blob([buf], { type: cleanMime }), `audio.${mimeToExt(cleanMime)}`);
        if (model) form.append('model', model);
        form.append('language', 'zh');
        if (trimmedHotword) form.append('prompt', trimmedHotword);

        const url = joinUrl(asrCfg.baseUrl, asrCfg.path || '/audio/transcriptions');
        const headers = asrCfg.apiKey ? { Authorization: `Bearer ${asrCfg.apiKey}` } : {};
        const response = await doFetch(url, {
          method: 'POST',
          headers,
          body: form,
          redirect: 'error',
          signal
        });

        if (response.status >= 300 && response.status < 400) {
          cancelResponseBody(response);
          throw mapHttpStatusToVoiceError(response.status);
        }
        if (!response.ok) {
          cancelResponseBody(response);
          throw mapHttpStatusToVoiceError(response.status);
        }

        const payload = await parseResponseJson(response);
        if (typeof payload?.text !== 'string') {
          throw new VoiceError('VOICE_UPSTREAM_ERROR', '语音识别返回格式无效。', 502);
        }

        const latencyMs = Date.now() - started;
        metrics?.recordVoiceAsr({ latencyMs, ok: true, provider });
        return { text: payload.text.trim(), latencyMs, provider, model };
      }

      if (provider === 'dashscope') {
        if (!model) {
          throw new VoiceError('VOICE_INVALID_INPUT', '未配置语音识别模型（VOICE_ASR_MODEL）。', 400);
        }
        const url = joinUrl(asrCfg.baseUrl || 'https://dashscope.aliyuncs.com', asrCfg.path || '/compatible-mode/v1/chat/completions');
        const headers = {
          'Content-Type': 'application/json',
          ...(asrCfg.apiKey ? { Authorization: `Bearer ${asrCfg.apiKey}` } : {})
        };
        const messages = [];
        if (trimmedHotword) {
          messages.push({ role: 'system', content: [{ type: 'text', text: trimmedHotword }] });
        }
        messages.push({
          role: 'user',
          content: [
            {
              type: 'input_audio',
              input_audio: {
                data: `data:${cleanMime};base64,${buf.toString('base64')}`
              }
            }
          ]
        });
        const body = {
          model,
          stream: false,
          messages,
          asr_options: {
            language: 'zh',
            enable_itn: true
          }
        };

        const response = await doFetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          redirect: 'error',
          signal
        });

        if (response.status >= 300 && response.status < 400) {
          cancelResponseBody(response);
          throw mapHttpStatusToVoiceError(response.status);
        }
        if (!response.ok) {
          cancelResponseBody(response);
          throw mapHttpStatusToVoiceError(response.status);
        }

        const payload = await parseResponseJson(response);
        if (!payload || typeof payload !== 'object') {
          throw new VoiceError('VOICE_UPSTREAM_ERROR', '语音识别返回格式无效。', 502);
        }
        checkDashScopePayloadError(payload);

        const text = extractDashScopeAsrText(payload);
        if (typeof text !== 'string') {
          throw new VoiceError('VOICE_UPSTREAM_ERROR', '语音识别返回格式无效。', 502);
        }

        const latencyMs = Date.now() - started;
        metrics?.recordVoiceAsr({ latencyMs, ok: true, provider });
        return { text: text.trim(), latencyMs, provider, model };
      }

      if (provider === 'volcengine') {
        const requestId = randomUUID();
        const url = joinUrl(asrCfg.baseUrl, asrCfg.path || '/api/v3/auc/bigmodel/recognize/flash');
        const headers = buildVolcHeaders(asrCfg, requestId);
        const body = {
          user: { uid: 'tjgd-agent' },
          audio: {
            format: mimeToExt(cleanMime),
            data: buf.toString('base64')
          },
          request: {
            model_name: model || 'bigmodel',
            enable_itn: true,
            enable_punc: true,
            ...(trimmedHotword ? { corpus: { context: trimmedHotword } } : {})
          }
        };

        const response = await doFetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          redirect: 'error',
          signal
        });

        if (response.status >= 300 && response.status < 400) {
          cancelResponseBody(response);
          throw mapHttpStatusToVoiceError(response.status);
        }
        if (!response.ok) {
          cancelResponseBody(response);
          throw mapHttpStatusToVoiceError(response.status);
        }

        checkVolcApiStatusHeader(response);

        const payload = await parseResponseJson(response);
        if (!payload || typeof payload !== 'object') {
          throw new VoiceError('VOICE_UPSTREAM_ERROR', '语音识别返回格式无效。', 502);
        }
        checkVolcPayloadCode(payload);

        const text = extractVolcAsrText(payload);
        if (typeof text !== 'string') {
          throw new VoiceError('VOICE_UPSTREAM_ERROR', '语音识别返回格式无效。', 502);
        }

        const latencyMs = Date.now() - started;
        metrics?.recordVoiceAsr({ latencyMs, ok: true, provider });
        return { text: text.trim(), latencyMs, provider, model: model || 'bigmodel' };
      }

      throw new VoiceError('VOICE_UPSTREAM_ERROR', '不支持的语音识别服务商配置。', 502);
    } catch (error) {
      const latencyMs = Date.now() - started;
      if (externalSignal?.aborted) {
        metrics?.recordVoiceAsr({ latencyMs, ok: false, provider, errorCode: 'VOICE_ABORTED' });
        throw externalSignal.reason ?? error;
      }

      let mapped;
      if (timeoutSignal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        mapped = new VoiceError('VOICE_TIMEOUT', VOICE_ERROR_DEFAULT_MESSAGE.VOICE_TIMEOUT, 504);
      } else if (error instanceof VoiceError) {
        mapped = error;
      } else {
        mapped = new VoiceError('VOICE_UPSTREAM_ERROR', VOICE_ERROR_DEFAULT_MESSAGE.VOICE_UPSTREAM_ERROR, 502);
      }

      metrics?.recordVoiceAsr({ latencyMs, ok: false, provider, errorCode: mapped.code });
      throw mapped;
    }
  }

  async function synthesize({ text, voice, format, signal: externalSignal } = {}) {
    if (!isTtsEnabled()) {
      throw new VoiceError('VOICE_DISABLED', '当前未启用语音播报功能。', 503);
    }

    const normalizedText = typeof text === 'string' ? text.trim() : '';
    if (!normalizedText) {
      throw new VoiceError('VOICE_INVALID_INPUT', '播报文本不能为空。', 400);
    }
    if (ttsCfg.maxChars && normalizedText.length > ttsCfg.maxChars) {
      throw new VoiceError('VOICE_INVALID_INPUT', `播报文本超过最大长度限制（${ttsCfg.maxChars} 字符）。`, 400);
    }

    const provider = ttsCfg.provider || 'volcengine';
    const targetFormat = format || ttsCfg.format || (provider === 'dashscope' ? 'wav' : 'mp3');
    if (targetFormat !== 'mp3' && targetFormat !== 'wav') {
      throw new VoiceError('VOICE_INVALID_INPUT', '不支持的音频输出格式。', 400);
    }
    if (provider === 'dashscope' && targetFormat !== 'wav') {
      throw new VoiceError('VOICE_INVALID_INPUT', '阿里云百炼语音合成仅支持 wav 格式。', 400);
    }
    if (externalSignal?.aborted) {
      throw externalSignal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    const targetVoice = voice || ttsCfg.voice || '';
    const ttsSpeed = Number.isFinite(ttsCfg.speed) && ttsCfg.speed >= 0.5 && ttsCfg.speed <= 2 ? ttsCfg.speed : 1;
    const started = Date.now();
    const model = ttsCfg.model || '';
    const { signal, timeoutSignal } = composeSignal(externalSignal, ttsCfg.timeoutMs ?? 15000);

    try {
      if (provider === 'mock') {
        const audioBuffer = createMockWavBuffer();
        const latencyMs = Date.now() - started;
        metrics?.recordVoiceTts({ latencyMs, ok: true, provider, chars: normalizedText.length });
        return { audioBuffer, contentType: 'audio/wav', latencyMs, provider, model: model || 'mock-tts', playbackRate: ttsSpeed };
      }

      if (provider === 'openai-compat') {
        const url = joinUrl(ttsCfg.baseUrl, ttsCfg.path || '/audio/speech');
        const headers = {
          'Content-Type': 'application/json',
          ...(ttsCfg.apiKey ? { Authorization: `Bearer ${ttsCfg.apiKey}` } : {})
        };
        const body = {
          ...(model ? { model } : {}),
          input: normalizedText,
          voice: targetVoice || 'alloy',
          response_format: targetFormat,
          ...(ttsSpeed !== 1 ? { speed: ttsSpeed } : {})
        };

        const response = await doFetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          redirect: 'error',
          signal
        });

        if (response.status >= 300 && response.status < 400) {
          cancelResponseBody(response);
          throw mapHttpStatusToVoiceError(response.status);
        }
        if (!response.ok) {
          cancelResponseBody(response);
          throw mapHttpStatusToVoiceError(response.status);
        }

        const respContentType = readOptionalContentType(response);
        if (!isAllowedAudioContentType(respContentType)) {
          cancelResponseBody(response);
          throw new VoiceError('VOICE_UPSTREAM_ERROR', '语音合成返回了非音频内容。', 502);
        }

        const audioBuffer = Buffer.from(await response.arrayBuffer());
        if (!audioBuffer.length) {
          throw new VoiceError('VOICE_UPSTREAM_ERROR', '语音合成返回音频为空。', 502);
        }

        const latencyMs = Date.now() - started;
        metrics?.recordVoiceTts({ latencyMs, ok: true, provider, chars: normalizedText.length });
        return {
          audioBuffer,
          contentType: contentTypeForFormat(targetFormat),
          latencyMs,
          provider,
          model
        };
      }

      if (provider === 'dashscope') {
        if (!model) {
          throw new VoiceError('VOICE_INVALID_INPUT', '未配置语音合成模型（VOICE_TTS_MODEL）。', 400);
        }
        if (!targetVoice) {
          throw new VoiceError('VOICE_INVALID_INPUT', '未配置语音合成音色（VOICE_TTS_VOICE）。', 400);
        }
        const url = joinUrl(
          ttsCfg.baseUrl || 'https://dashscope.aliyuncs.com',
          ttsCfg.path || '/api/v1/services/aigc/multimodal-generation/generation'
        );
        const headers = {
          'Content-Type': 'application/json',
          ...(ttsCfg.apiKey ? { Authorization: `Bearer ${ttsCfg.apiKey}` } : {})
        };
        const body = {
          model,
          input: {
            text: normalizedText,
            voice: targetVoice,
            language_type: 'Chinese'
          }
        };

        const response = await doFetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          redirect: 'error',
          signal
        });

        if (response.status >= 300 && response.status < 400) {
          cancelResponseBody(response);
          throw mapHttpStatusToVoiceError(response.status);
        }
        if (!response.ok) {
          cancelResponseBody(response);
          throw mapHttpStatusToVoiceError(response.status);
        }

        const payload = await parseResponseJson(response);
        if (!payload || typeof payload !== 'object') {
          throw new VoiceError('VOICE_UPSTREAM_ERROR', '语音合成返回格式无效。', 502);
        }
        checkDashScopePayloadError(payload);

        const audioObj = payload.output?.audio;
        let audioBuffer;
        let resolvedContentType = 'audio/wav';

        if (typeof audioObj?.data === 'string' && audioObj.data.trim()) {
          audioBuffer = Buffer.from(audioObj.data.trim(), 'base64');
        } else if (typeof audioObj?.url === 'string' && audioObj.url.trim()) {
          const downloadUrl = audioObj.url.trim();
          const allowlist = [ttsCfg.baseUrl || 'https://dashscope.aliyuncs.com', '*.aliyuncs.com'];
          if (!isAllowedAudioDownloadUrl(downloadUrl, allowlist)) {
            throw new VoiceError('VOICE_UPSTREAM_ERROR', '语音服务返回的音频地址未通过安全校验。', 502);
          }
          const dlRes = await doFetch(downloadUrl, {
            method: 'GET',
            redirect: 'error',
            signal
          });
          if (dlRes.status >= 300 && dlRes.status < 400) {
            cancelResponseBody(dlRes);
            throw mapHttpStatusToVoiceError(dlRes.status);
          }
          if (!dlRes.ok) {
            cancelResponseBody(dlRes);
            throw mapHttpStatusToVoiceError(dlRes.status);
          }
          const dlType = readOptionalContentType(dlRes);
          if (!isAllowedAudioContentType(dlType)) {
            cancelResponseBody(dlRes);
            throw new VoiceError('VOICE_UPSTREAM_ERROR', '语音合成下载返回了非音频内容。', 502);
          }
          audioBuffer = Buffer.from(await dlRes.arrayBuffer());
          if (dlType === 'audio/mpeg' || dlType === 'audio/mp3') {
            resolvedContentType = 'audio/mpeg';
          }
        } else {
          throw new VoiceError('VOICE_UPSTREAM_ERROR', '语音合成返回音频为空。', 502);
        }

        if (!audioBuffer || !audioBuffer.length) {
          throw new VoiceError('VOICE_UPSTREAM_ERROR', '语音合成返回音频为空。', 502);
        }

        const latencyMs = Date.now() - started;
        metrics?.recordVoiceTts({ latencyMs, ok: true, provider, chars: normalizedText.length });
        return {
          audioBuffer,
          contentType: resolvedContentType,
          latencyMs,
          provider,
          model,
          playbackRate: ttsSpeed
        };
      }

      if (provider === 'volcengine') {
        const requestId = randomUUID();
        const url = joinUrl(ttsCfg.baseUrl, ttsCfg.path || '/api/v1/tts');
        const headers = buildVolcHeaders(ttsCfg, requestId, { useV1Bearer: true });
        const body = {
          app: {
            appid: ttsCfg.appId,
            token: ttsCfg.accessKey || 'access_token',
            ...(ttsCfg.cluster ? { cluster: ttsCfg.cluster } : {})
          },
          user: { uid: 'tjgd-agent' },
          audio: {
            voice_type: targetVoice,
            encoding: targetFormat,
            rate: 16000,
            ...(ttsSpeed !== 1 ? { speed_ratio: ttsSpeed } : {})
          },
          request: {
            reqid: requestId,
            text: normalizedText,
            operation: 'query',
            ...(model ? { model } : {})
          }
        };

        const response = await doFetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          redirect: 'error',
          signal
        });

        if (response.status >= 300 && response.status < 400) {
          cancelResponseBody(response);
          throw mapHttpStatusToVoiceError(response.status);
        }
        if (!response.ok) {
          cancelResponseBody(response);
          throw mapHttpStatusToVoiceError(response.status);
        }

        checkVolcApiStatusHeader(response);

        const respContentType = readOptionalContentType(response);
        let audioBuffer;
        let resolvedContentType = contentTypeForFormat(targetFormat);

        if (respContentType.startsWith('audio/') || respContentType === 'application/octet-stream') {
          audioBuffer = Buffer.from(await response.arrayBuffer());
          if (respContentType === 'audio/wav' || respContentType === 'audio/wave' || respContentType === 'audio/x-wav') {
            resolvedContentType = 'audio/wav';
          } else if (respContentType === 'audio/mpeg' || respContentType === 'audio/mp3') {
            resolvedContentType = 'audio/mpeg';
          }
        } else {
          const payload = await parseResponseJson(response);
          if (!payload || typeof payload !== 'object') {
            throw new VoiceError('VOICE_UPSTREAM_ERROR', '语音合成返回格式无效。', 502);
          }
          checkVolcPayloadCode(payload);

          const candidateUrl =
            payload.audio_url ??
            payload.url ??
            payload.data?.url ??
            (typeof payload.data === 'string' && /^[a-z][a-z0-9+.-]*:/i.test(payload.data.trim()) ? payload.data.trim() : '');

          if (candidateUrl) {
            if (!isAllowedAudioDownloadUrl(candidateUrl, ttsCfg.baseUrl)) {
              throw new VoiceError('VOICE_UPSTREAM_ERROR', '语音服务返回的音频地址未通过安全校验。', 502);
            }
            const dlRes = await doFetch(candidateUrl, {
              method: 'GET',
              redirect: 'error',
              signal
            });
            if (dlRes.status >= 300 && dlRes.status < 400) {
              cancelResponseBody(dlRes);
              throw mapHttpStatusToVoiceError(dlRes.status);
            }
            if (!dlRes.ok) {
              cancelResponseBody(dlRes);
              throw mapHttpStatusToVoiceError(dlRes.status);
            }
            const dlType = readOptionalContentType(dlRes);
            if (!isAllowedAudioContentType(dlType)) {
              cancelResponseBody(dlRes);
              throw new VoiceError('VOICE_UPSTREAM_ERROR', '语音合成下载返回了非音频内容。', 502);
            }
            audioBuffer = Buffer.from(await dlRes.arrayBuffer());
            if (dlType === 'audio/wav' || dlType === 'audio/wave' || dlType === 'audio/x-wav') {
              resolvedContentType = 'audio/wav';
            } else if (dlType === 'audio/mpeg' || dlType === 'audio/mp3') {
              resolvedContentType = 'audio/mpeg';
            }
          } else {
            const b64 = payload.data ?? payload.audio ?? payload.result?.audio;
            if (typeof b64 !== 'string' || !b64.trim()) {
              throw new VoiceError('VOICE_UPSTREAM_ERROR', '语音合成返回音频为空。', 502);
            }
            audioBuffer = Buffer.from(b64.trim(), 'base64');
          }
        }

        if (!audioBuffer || !audioBuffer.length) {
          throw new VoiceError('VOICE_UPSTREAM_ERROR', '语音合成返回音频为空。', 502);
        }

        const latencyMs = Date.now() - started;
        metrics?.recordVoiceTts({ latencyMs, ok: true, provider, chars: normalizedText.length });
        return {
          audioBuffer,
          contentType: resolvedContentType,
          latencyMs,
          provider,
          model: model || 'volcengine-tts'
        };
      }

      throw new VoiceError('VOICE_UPSTREAM_ERROR', '不支持的语音合成服务商配置。', 502);
    } catch (error) {
      const latencyMs = Date.now() - started;
      if (externalSignal?.aborted) {
        metrics?.recordVoiceTts({ latencyMs, ok: false, provider, chars: normalizedText.length, errorCode: 'VOICE_ABORTED' });
        throw externalSignal.reason ?? error;
      }

      let mapped;
      if (timeoutSignal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        mapped = new VoiceError('VOICE_TIMEOUT', VOICE_ERROR_DEFAULT_MESSAGE.VOICE_TIMEOUT, 504);
      } else if (error instanceof VoiceError) {
        mapped = error;
      } else {
        mapped = new VoiceError('VOICE_UPSTREAM_ERROR', VOICE_ERROR_DEFAULT_MESSAGE.VOICE_UPSTREAM_ERROR, 502);
      }

      metrics?.recordVoiceTts({ latencyMs, ok: false, provider, chars: normalizedText.length, errorCode: mapped.code });
      throw mapped;
    }
  }

  return {
    isAsrEnabled,
    isTtsEnabled,
    transcribe,
    synthesize
  };
}

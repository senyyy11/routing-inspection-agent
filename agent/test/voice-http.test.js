import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { parseVoiceConfig } from '../backend/config.js';
import { createChatService } from '../backend/chat-service.js';
import { createHttpServer } from '../backend/http.js';
import { createVoiceService } from '../backend/voice-service.js';
import { createMetrics } from '../harness/metrics.js';
import { VoiceError, createVoiceClient } from '../llm/voice-client.js';

function createValidWavBuffer(byteLength = 450) {
  const size = Math.max(44, byteLength);
  const buf = Buffer.alloc(size);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(size - 8, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(size - 44, 40);
  return buf;
}

function createInMemoryStore() {
  const chats = new Map();
  const messages = new Map();
  return {
    async listChats() { return [...chats.values()]; },
    async get(id) { return chats.get(id) ?? null; },
    async create(session) { chats.set(session.id, structuredClone(session)); messages.set(session.id, []); return structuredClone(session); },
    async save(session) { chats.set(session.id, structuredClone(session)); },
    async remove(id) { chats.delete(id); messages.delete(id); },
    async archive(id) { const c = chats.get(id); if (c) c.archived = true; },
    async messages(id) { return messages.get(id) ?? []; },
    async appendMessage(id, msg) { const list = messages.get(id) ?? []; list.push(msg); messages.set(id, list); },
    async listTasks() { return []; },
    async deviceOverview() { return {}; },
    async pointCatalog() { return createDynamicCatalog('default'); }
  };
}

function createDynamicCatalog(kind = 'catalogA') {
  if (kind === 'catalogB') {
    return {
      devices: [{ id: 'dev-b', name: '测试设备乙' }],
      points: [
        { point_id: 'pt-b1', name: '测试点位二', aliases: ['二号位'], number: 1, region: '测试二区' }
      ],
      detections: { cap_b: '检测能力乙' },
      skills: { inspection: { name: '巡检' } },
      defaultRoute: ['pt-b1']
    };
  }
  return {
    devices: [{ id: 'dev-a', name: '测试设备甲' }],
    points: [
      { point_id: 'pt-a1', name: '测试点位一', aliases: ['一号位'], number: 1, region: '测试一区' },
      { point_id: 'pt-a2', name: '测试点位三', aliases: ['三号位'], number: 2, region: '测试一区' }
    ],
    detections: { cap_a: '检测能力甲' },
    skills: { inspection: { name: '巡检' } },
    defaultRoute: ['pt-a1', 'pt-a2']
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

let tcpLoopbackAvailable = null;

function isSandboxSocketError(err) {
  const code = err?.code ?? err?.cause?.code;
  return code === 'EACCES' || code === 'EPERM';
}

function normalizeBody(body) {
  if (body === undefined || body === null) return null;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (typeof body.getReader === 'function') return body;
  return Buffer.from(String(body), 'utf8');
}

function createInProcessFetch(server) {
  return (path, init = {}) => new Promise((resolveResponse, rejectResponse) => {
    const signal = init.signal;
    if (signal?.aborted) {
      rejectResponse(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
      return;
    }

    const req = new PassThrough();
    const hdrs = new Headers(init.headers ?? {});
    const reqHeaders = {};
    hdrs.forEach((value, key) => {
      reqHeaders[key.toLowerCase()] = value;
    });
    const normalized = normalizeBody(init.body);
    const isStreamBody = normalized && typeof normalized.getReader === 'function';
    if (normalized && !isStreamBody && reqHeaders['content-length'] === undefined) {
      reqHeaders['content-length'] = String(normalized.length);
    }

    req.method = (init.method ?? 'GET').toUpperCase();
    req.url = path;
    req.headers = reqHeaders;
    req.httpVersion = '1.1';
    req.socket = { remoteAddress: '127.0.0.1' };
    req.connection = req.socket;

    const res = new EventEmitter();
    const headerStore = new Map();
    let timeoutTimer = null;
    let streamController = null;
    let settled = false;

    const clearResTimeout = () => {
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
    };

    const bodyStream = new ReadableStream({
      start(controller) { streamController = controller; },
      cancel() { res.destroy(); }
    });

    res.statusCode = 200;
    res.headersSent = false;
    res.destroyed = false;
    res.writableEnded = false;
    res.setHeader = (name, value) => {
      if (!res.headersSent) headerStore.set(String(name).toLowerCase(), { name: String(name), value });
    };
    res.getHeader = name => headerStore.get(String(name).toLowerCase())?.value;
    res.removeHeader = name => { headerStore.delete(String(name).toLowerCase()); };
    res.setTimeout = (ms, cb) => {
      clearResTimeout();
      if (Number.isFinite(ms) && ms > 0 && typeof cb === 'function') {
        timeoutTimer = setTimeout(cb, ms);
        timeoutTimer.unref?.();
      }
      return res;
    };

    const finalizeHeaders = (status, reasonOrHeaders, maybeHeaders) => {
      if (res.headersSent) return;
      res.statusCode = Number(status) || res.statusCode || 200;
      const extraHeaders = (reasonOrHeaders && typeof reasonOrHeaders === 'object')
        ? reasonOrHeaders
        : (maybeHeaders && typeof maybeHeaders === 'object' ? maybeHeaders : null);
      const responseHeaders = new Headers();
      for (const { name, value } of headerStore.values()) {
        if (Array.isArray(value)) {
          for (const v of value) responseHeaders.append(name, String(v));
        } else if (value !== undefined) {
          responseHeaders.set(name, String(value));
        }
      }
      if (extraHeaders) {
        for (const [key, value] of Object.entries(extraHeaders)) {
          if (Array.isArray(value)) {
            responseHeaders.delete(key);
            for (const v of value) responseHeaders.append(key, String(v));
          } else if (value !== undefined) {
            responseHeaders.set(key, String(value));
          }
        }
      }
      res.headersSent = true;
      if (!settled) {
        settled = true;
        const noBodyStatus = res.statusCode === 204 || res.statusCode === 205 || res.statusCode === 304;
        if (noBodyStatus) {
          try { streamController?.close(); } catch {}
        }
        resolveResponse(new Response(noBodyStatus ? null : bodyStream, {
          status: res.statusCode,
          headers: responseHeaders
        }));
      }
    };

    res.writeHead = (status, reasonOrHeaders, maybeHeaders) => {
      finalizeHeaders(status, reasonOrHeaders, maybeHeaders);
      return res;
    };
    res.write = chunk => {
      if (res.destroyed || res.writableEnded) return false;
      if (!res.headersSent) finalizeHeaders(res.statusCode);
      if (chunk !== undefined && chunk !== null && chunk.length !== 0) {
        const buf = Buffer.isBuffer(chunk)
          ? chunk
          : (typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
        try { streamController?.enqueue(new Uint8Array(buf)); } catch { return false; }
      }
      return true;
    };
    res.end = chunk => {
      if (res.writableEnded || res.destroyed) return res;
      if (!res.headersSent) finalizeHeaders(res.statusCode);
      if (chunk !== undefined && chunk !== null && chunk.length !== 0) res.write(chunk);
      res.writableEnded = true;
      clearResTimeout();
      cleanupAbort();
      try { streamController?.close(); } catch {}
      res.emit('finish');
      res.emit('close');
      return res;
    };
    res.destroy = err => {
      if (res.destroyed) return res;
      res.destroyed = true;
      clearResTimeout();
      cleanupAbort();
      if (!settled) {
        settled = true;
        rejectResponse(err ?? new Error('In-process response destroyed'));
      } else {
        try {
          if (err) streamController?.error(err);
          else streamController?.close();
        } catch {}
      }
      res.emit('close');
      return res;
    };

    const onAbort = () => {
      const abortErr = signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      req.destroy(abortErr);
      res.destroy(abortErr);
    };
    const cleanupAbort = () => { signal?.removeEventListener('abort', onAbort); };
    signal?.addEventListener('abort', onAbort, { once: true });

    server.emit('request', req, res);
    if (isStreamBody) {
      const reader = normalized.getReader();
      (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!req.destroyed) req.write(Buffer.from(value));
          }
          if (!req.destroyed) req.end();
        } catch (err) {
          req.destroy(err);
        }
      })();
    } else if (normalized && normalized.length > 0) {
      req.end(normalized);
    } else {
      req.end();
    }
  });
}

async function startServer({ voice, metrics, catalog = createDynamicCatalog() } = {}) {
  const store = createInMemoryStore();
  const conversations = createChatService({
    store,
    catalog,
    loadCatalog: async () => catalog,
    runTurn: async () => ({ text: 'ok' }),
    device: async () => ({ state: 'idle' })
  });
  const server = createHttpServer(conversations, async () => true, null, { metrics, voice });
  let listening = false;
  let baseUrl = null;
  let useInProcess = tcpLoopbackAvailable === false;

  if (!useInProcess) {
    try {
      await new Promise((resolve, reject) => {
        const onErr = err => { server.off('listening', onListen); reject(err); };
        const onListen = () => { server.off('error', onErr); resolve(); };
        server.once('error', onErr);
        server.once('listening', onListen);
        server.listen(0, '127.0.0.1');
      });
      listening = true;
      const { port } = server.address();
      baseUrl = `http://127.0.0.1:${port}`;
      if (tcpLoopbackAvailable === null) {
        const probe = await globalThis.fetch(`${baseUrl}/health/live`);
        await probe.arrayBuffer();
        tcpLoopbackAvailable = true;
      }
    } catch (err) {
      if (!isSandboxSocketError(err)) {
        if (listening) await new Promise(resolve => server.close(resolve));
        throw err;
      }
      tcpLoopbackAvailable = false;
      useInProcess = true;
      if (listening) {
        await new Promise(resolve => server.close(resolve));
        listening = false;
      }
      baseUrl = null;
    }
  }

  const srvFetch = useInProcess
    ? createInProcessFetch(server)
    : (path, init) => globalThis.fetch(`${baseUrl}${path}`, init);

  return {
    server,
    baseUrl,
    fetch: srvFetch,
    async close() {
      server.closeTaskStreams?.();
      if (listening) {
        await new Promise(resolve => server.close(resolve));
        listening = false;
      }
      await conversations.drain();
    }
  };
}

test('disabled or omitted voice keeps requestTimeout=15000, exposes safe config, and returns 503 VOICE_DISABLED', async () => {
  const srvOmitted = await startServer();
  try {
    assert.equal(srvOmitted.server.requestTimeout, 15000);
    const cfgRes = await srvOmitted.fetch('/api/voice/config');
    assert.equal(cfgRes.status, 200);
    assert.deepEqual(await cfgRes.json(), {
      enabled: false,
      asrEnabled: false,
      ttsEnabled: false,
      maxDurationSec: 60,
      maxTextChars: 400
    });

    const asrRes = await srvOmitted.fetch('/api/voice/asr', {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: createValidWavBuffer()
    });
    assert.equal(asrRes.status, 503);
    assert.equal((await asrRes.json()).code, 'VOICE_DISABLED');

    const ttsRes = await srvOmitted.fetch('/api/voice/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '测试' })
    });
    assert.equal(ttsRes.status, 503);
    assert.equal((await ttsRes.json()).code, 'VOICE_DISABLED');
  } finally {
    await srvOmitted.close();
  }

  const disabledCfg = parseVoiceConfig({});
  const disabledVoice = createVoiceService({
    config: disabledCfg,
    voiceClient: createVoiceClient(disabledCfg),
    loadCatalog: async () => createDynamicCatalog()
  });
  const srvDisabled = await startServer({ voice: disabledVoice });
  try {
    assert.equal(srvDisabled.server.requestTimeout, 15000);
    assert.equal(disabledVoice.isEnabled(), false);
  } finally {
    await srvDisabled.close();
  }
});

test('enabled voice sets requestTimeout=45000 and /api/voice/config returns exact 5 keys with zero secrets', async () => {
  const cfg = parseVoiceConfig({
    VOICE_PROVIDER: 'openai-compat',
    VOICE_BASE_URL: 'https://internal.secret.voice.local/v1',
    VOICE_API_KEY: 'SUPER-SECRET-KEY-999',
    VOICE_ASR_MODEL: 'whisper-1',
    VOICE_TTS_MODEL: 'tts-1',
    VOICE_TTS_MAX_CHARS: '280'
  });
  const metrics = createMetrics();
  const voice = createVoiceService({
    config: cfg,
    voiceClient: createVoiceClient(cfg, { fetch: async () => Response.json({ text: 'ok' }), metrics }),
    loadCatalog: async () => createDynamicCatalog(),
    metrics
  });
  const srv = await startServer({ voice, metrics });
  try {
    assert.equal(srv.server.requestTimeout, 45000);
    const res = await srv.fetch('/api/voice/config');
    assert.equal(res.status, 200);
    const raw = await res.text();
    for (const secret of ['SUPER-SECRET-KEY-999', 'internal.secret.voice.local', 'apiKey', 'accessKey', 'appId', 'baseUrl', 'resourceId', 'cluster']) {
      assert.equal(raw.includes(secret), false, `Must not leak ${secret}`);
    }
    const parsed = JSON.parse(raw);
    assert.deepEqual(Object.keys(parsed).sort(), ['asrEnabled', 'enabled', 'maxDurationSec', 'maxTextChars', 'ttsEnabled']);
    assert.deepEqual(parsed, {
      enabled: true,
      asrEnabled: true,
      ttsEnabled: true,
      maxDurationSec: 60,
      maxTextChars: 280
    });
  } finally {
    await srv.close();
  }

  // Partial enablement: ASR enabled, TTS disabled
  const asrOnlyCfg = parseVoiceConfig({
    VOICE_ASR_PROVIDER: 'openai-compat',
    VOICE_ASR_BASE_URL: 'https://asr.secret.local/v1',
    VOICE_ASR_API_KEY: 'sk-asr-only',
    VOICE_ASR_MODEL: 'whisper-1'
  });
  const asrOnlyVoice = createVoiceService({
    config: asrOnlyCfg,
    voiceClient: createVoiceClient(asrOnlyCfg, { fetch: async () => Response.json({ text: 'ok' }) }),
    loadCatalog: async () => createDynamicCatalog()
  });
  assert.deepEqual(asrOnlyVoice.getPublicConfig(), {
    enabled: true,
    asrEnabled: true,
    ttsEnabled: false,
    maxDurationSec: 60,
    maxTextChars: 400
  });
});

test('POST /api/voice/asr loads dynamic catalog, injects hotwords, corrects transcript, supports MIME variants, and avoids double metrics', async () => {
  const cfg = parseVoiceConfig({
    VOICE_PROVIDER: 'openai-compat',
    VOICE_BASE_URL: 'https://oai.test/v1',
    VOICE_API_KEY: 'sk-asr',
    VOICE_ASR_MODEL: 'whisper-1',
    VOICE_TTS_MODEL: 'tts-1'
  });
  const metrics = createMetrics();
  let activeCatalog = createDynamicCatalog('catalogA');
  const seenPrompts = [];
  const seenMimes = [];
  const client = createVoiceClient(cfg, {
    metrics,
    fetch: async (_url, init) => {
      seenPrompts.push(String(init.body.get('prompt') ?? ''));
      const file = init.body.get('file');
      seenMimes.push(file.type);
      const text = activeCatalog.points[0].point_id === 'pt-b1'
        ? '去测试店位二'
        : '去测试店位一';
      return Response.json({ text });
    }
  });
  const voice = createVoiceService({
    config: cfg,
    voiceClient: client,
    loadCatalog: async () => activeCatalog,
    metrics
  });
  const srv = await startServer({ voice, metrics, catalog: activeCatalog });
  try {
    const res1 = await srv.fetch('/api/voice/asr', {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav; codecs=1' },
      body: createValidWavBuffer(500)
    });
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.deepEqual(body1, {
      text: '去测试点位一',
      rawText: '去测试店位一',
      corrected: true,
      corrections: [{ from: '测试店位一', to: '测试点位一' }]
    });
    assert.ok(seenPrompts[0].includes('测试点位一'));
    assert.equal(metrics.snapshot().voice.asr.calls, 1);
    assert.equal(metrics.snapshot().voice.asr.success, 1);

    // Swap dynamic catalog at runtime -> hotwords & corrections switch immediately
    activeCatalog = createDynamicCatalog('catalogB');
    for (const [header, payload] of [
      ['audio/webm; codecs=opus', Buffer.from('WEBM_DATA')],
      ['audio/ogg', Buffer.from('OGG_DATA')],
      ['audio/mpeg', Buffer.from('MP3_DATA')],
      ['audio/mp3', Buffer.from('MP3_DATA_2')]
    ]) {
      const r = await srv.fetch('/api/voice/asr', {
        method: 'POST',
        headers: { 'Content-Type': header },
        body: payload
      });
      assert.equal(r.status, 200);
      const b = await r.json();
      assert.equal(b.text, '去测试点位二');
    }
    assert.ok(seenPrompts[1].includes('测试点位二'));
    assert.deepEqual(seenMimes, ['audio/wav', 'audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/mp3']);
    assert.equal(metrics.snapshot().voice.asr.calls, 5);
  } finally {
    await srv.close();
  }
});

test('POST /api/voice/asr rejects empty, unsupported MIME, fake WAV header (400) and oversized audio (413 + Connection: close)', async () => {
  const limit = 65536;
  const cfg = parseVoiceConfig({ VOICE_PROVIDER: 'mock', VOICE_ASR_MAX_BYTES: String(limit) });
  let transcribeCalls = 0;
  const client = {
    isAsrEnabled: () => true,
    isTtsEnabled: () => true,
    transcribe: async () => {
      transcribeCalls += 1;
      return { text: 'ok', latencyMs: 1, provider: 'mock', model: 'mock' };
    },
    synthesize: async () => ({ audioBuffer: createValidWavBuffer(), contentType: 'audio/wav', latencyMs: 1, provider: 'mock', model: 'mock' })
  };
  const voice = createVoiceService({ config: cfg, voiceClient: client, loadCatalog: async () => createDynamicCatalog() });
  const srv = await startServer({ voice });
  try {
    // 0-byte body
    const emptyRes = await srv.fetch('/api/voice/asr', {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: Buffer.alloc(0)
    });
    assert.equal(emptyRes.status, 400);
    assert.equal((await emptyRes.json()).code, 'VOICE_INVALID_INPUT');

    // Missing or unsupported MIME
    for (const badMime of ['application/json', 'text/plain', null]) {
      const res = await srv.fetch('/api/voice/asr', {
        method: 'POST',
        headers: badMime ? { 'Content-Type': badMime } : {},
        body: createValidWavBuffer()
      });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).code, 'VOICE_INVALID_INPUT');
    }

    // Fake WAV header
    for (const wavMime of ['audio/wav', 'audio/wave', 'audio/x-wav']) {
      const res = await srv.fetch('/api/voice/asr', {
        method: 'POST',
        headers: { 'Content-Type': wavMime },
        body: Buffer.from('FAKE_WAV_WITHOUT_RIFF_WAVE')
      });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).code, 'VOICE_INVALID_INPUT');
    }
    assert.equal(transcribeCalls, 0);

    // Exact maxBytes -> 200
    const exactBuf = Buffer.alloc(limit);
    createValidWavBuffer(450).copy(exactBuf);
    const okRes = await srv.fetch('/api/voice/asr', {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: exactBuf
    });
    assert.equal(okRes.status, 200);
    assert.equal(transcribeCalls, 1);

    // Over maxBytes -> 413 + Connection: close
    const overBuf = Buffer.alloc(limit + 1);
    createValidWavBuffer(450).copy(overBuf);
    const overRes = await srv.fetch('/api/voice/asr', {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: overBuf
    });
    assert.equal(overRes.status, 413);
    assert.equal(overRes.headers.get('connection'), 'close');
    assert.equal((await overRes.json()).code, 'VOICE_AUDIO_TOO_LARGE');
    assert.equal(transcribeCalls, 1);

    // Chunked over maxBytes without Content-Length -> 413 + Connection: close
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(exactBuf));
        controller.enqueue(new Uint8Array(Buffer.from('X')));
        controller.close();
      }
    });
    const chunkedOverRes = await srv.fetch('/api/voice/asr', {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: stream,
      duplex: 'half'
    });
    assert.equal(chunkedOverRes.status, 413);
    assert.equal(chunkedOverRes.headers.get('connection'), 'close');
    assert.equal((await chunkedOverRes.json()).code, 'VOICE_AUDIO_TOO_LARGE');
    assert.equal(transcribeCalls, 1);
  } finally {
    await srv.close();
  }
});

test('POST /api/voice/tts streams binary audio with security headers, strips control chars before cap, and rejects invalid inputs (400)', async () => {
  const cfg = parseVoiceConfig({ VOICE_PROVIDER: 'mock', VOICE_TTS_MAX_CHARS: '50' });
  const receivedTexts = [];
  const client = {
    isAsrEnabled: () => true,
    isTtsEnabled: () => true,
    transcribe: async () => ({ text: 'ok', latencyMs: 1, provider: 'mock', model: 'mock' }),
    synthesize: async ({ text }) => {
      receivedTexts.push(text);
      return { audioBuffer: createValidWavBuffer(120), contentType: 'audio/wav', latencyMs: 1, provider: 'mock', model: 'mock' };
    }
  };
  const voice = createVoiceService({ config: cfg, voiceClient: client, loadCatalog: async () => createDynamicCatalog() });
  const srv = await startServer({ voice });
  try {
    // Valid + control chars stripped before length check (50 valid + 5 control chars = 55 raw -> 50 cleaned)
    const okRes = await srv.fetch('/api/voice/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `${'巡'.repeat(50)}\u0000\u0007\u001F\u007F\u0001` })
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('content-type'), 'audio/wav');
    assert.equal(okRes.headers.get('cache-control'), 'no-store');
    assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(okRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(receivedTexts.at(-1), '巡'.repeat(50));
    const audio = Buffer.from(await okRes.arrayBuffer());
    assert.equal(audio.subarray(0, 4).toString('ascii'), 'RIFF');

    // Invalid inputs -> 400
    for (const payload of [
      JSON.stringify({}),
      JSON.stringify({ text: '   ' }),
      JSON.stringify({ text: '\u0000\u0007\u001F' }),
      JSON.stringify({ text: 123 }),
      JSON.stringify({ text: '测'.repeat(51) }),
      '{bad-json'
    ]) {
      const badRes = await srv.fetch('/api/voice/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload
      });
      assert.equal(badRes.status, 400);
    }
  } finally {
    await srv.close();
  }
});

test('ASR and TTS concurrency gates return 429 VOICE_BUSY and release slots in finally on upstream or catalog errors', async () => {
  const cfg = parseVoiceConfig({
    VOICE_PROVIDER: 'openai-compat',
    VOICE_BASE_URL: 'https://oai.test/v1',
    VOICE_API_KEY: 'sk-conc',
    VOICE_ASR_MODEL: 'whisper-1',
    VOICE_TTS_MODEL: 'tts-1',
    VOICE_ASR_CONCURRENCY: '1',
    VOICE_TTS_CONCURRENCY: '1'
  });
  const asrGate = deferred();
  const ttsGate = deferred();
  let asrCall = 0;
  let ttsCall = 0;
  let failCatalog = false;

  const client = {
    isAsrEnabled: () => true,
    isTtsEnabled: () => true,
    transcribe: async () => {
      asrCall += 1;
      if (asrCall === 1) return asrGate.promise;
      return { text: 'ASR恢复', latencyMs: 1, provider: 'openai-compat', model: 'whisper-1' };
    },
    synthesize: async () => {
      ttsCall += 1;
      if (ttsCall === 1) return ttsGate.promise;
      return { audioBuffer: Buffer.from('TTS_OK'), contentType: 'audio/mpeg', latencyMs: 1, provider: 'openai-compat', model: 'tts-1' };
    }
  };
  const voice = createVoiceService({
    config: cfg,
    voiceClient: client,
    loadCatalog: async () => {
      if (failCatalog) throw new Error('catalog outage');
      return createDynamicCatalog();
    }
  });
  const srv = await startServer({ voice });
  try {
    // ASR concurrency 429 & finally release
    const asrReq1 = srv.fetch('/api/voice/asr', {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: createValidWavBuffer()
    });
    await new Promise(r => setTimeout(r, 20));
    const asrReq2 = await srv.fetch('/api/voice/asr', {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: createValidWavBuffer()
    });
    assert.equal(asrReq2.status, 429);
    assert.equal((await asrReq2.json()).code, 'VOICE_BUSY');

    asrGate.reject(new VoiceError('VOICE_UPSTREAM_ERROR', '上游错误', 502));
    assert.equal((await asrReq1).status, 502);

    // Also verify catalog failure releases slot
    failCatalog = true;
    await assert.rejects(() => voice.transcribeAudio({ audioBuffer: createValidWavBuffer(), mimeType: 'audio/wav' }));
    failCatalog = false;

    const asrReq3 = await srv.fetch('/api/voice/asr', {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: createValidWavBuffer()
    });
    assert.equal(asrReq3.status, 200);
    assert.equal((await asrReq3.json()).text, 'ASR恢复');

    // TTS concurrency 429 & finally release
    const ttsReq1 = srv.fetch('/api/voice/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '第一句' })
    });
    await new Promise(r => setTimeout(r, 20));
    const ttsReq2 = await srv.fetch('/api/voice/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '第二句' })
    });
    assert.equal(ttsReq2.status, 429);
    assert.equal((await ttsReq2.json()).code, 'VOICE_BUSY');

    ttsGate.reject(new VoiceError('VOICE_TIMEOUT', '超时', 504));
    assert.equal((await ttsReq1).status, 504);

    const ttsReq3 = await srv.fetch('/api/voice/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'TTS恢复' })
    });
    assert.equal(ttsReq3.status, 200);
    assert.equal(ttsReq3.headers.get('content-type'), 'audio/mpeg');
    assert.equal(Buffer.from(await ttsReq3.arrayBuffer()).toString(), 'TTS_OK');
  } finally {
    await srv.close();
  }
});

test('http.js preserves VoiceError 5xx statuses (502, 503, 504) with { error, code }', async () => {
  const cfg = parseVoiceConfig({ VOICE_PROVIDER: 'mock' });
  let nextErr;
  const client = {
    isAsrEnabled: () => true,
    isTtsEnabled: () => true,
    transcribe: async () => { throw nextErr; },
    synthesize: async () => { throw nextErr; }
  };
  const voice = createVoiceService({ config: cfg, voiceClient: client, loadCatalog: async () => createDynamicCatalog() });
  const srv = await startServer({ voice });
  try {
    for (const [code, status] of [
      ['VOICE_UPSTREAM_AUTH', 502],
      ['VOICE_DISABLED', 503],
      ['VOICE_TIMEOUT', 504]
    ]) {
      nextErr = new VoiceError(code, `err-${code}`, status);
      const res = await srv.fetch('/api/voice/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '测试' })
      });
      assert.equal(res.status, status);
      assert.deepEqual(await res.json(), { error: `err-${code}`, code });
    }
  } finally {
    await srv.close();
  }
});

test('existing /api/chats 12KB limit (413) and explicit 15s readBody timeout (408) remain intact when voice is enabled', async t => {
  const cfg = parseVoiceConfig({ VOICE_PROVIDER: 'mock' });
  const voice = createVoiceService({
    config: cfg,
    voiceClient: createVoiceClient(cfg),
    loadCatalog: async () => createDynamicCatalog()
  });
  const srv = await startServer({ voice });
  try {
    assert.equal(srv.server.requestTimeout, 45000);

    // > 12000 bytes -> 413 + Connection: close
    const overRes = await srv.fetch('/api/chats', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'x'.repeat(12000) })
    });
    assert.equal(overRes.status, 413);
    assert.equal(overRes.headers.get('connection'), 'close');

    // Malformed JSON -> 400
    const badJsonRes = await srv.fetch('/api/chats', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid'
    });
    assert.equal(badJsonRes.status, 400);
  } finally {
    await srv.close();
  }

  // Verify explicit 15000ms readBody deadline fires at 15s without waiting 45s
  const httpSrc = readFileSync(new URL('../backend/http.js', import.meta.url), 'utf8');
  assert.match(httpSrc, /15000|15_000/);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cat = createDynamicCatalog();
  const conv = createChatService({
    store: createInMemoryStore(),
    catalog: cat,
    loadCatalog: async () => cat,
    runTurn: async () => ({ text: 'ok' }),
    device: async () => ({ state: 'idle' })
  });
  const server = createHttpServer(conv, async () => true, null, { voice });
  try {
    const req = new PassThrough();
    req.url = '/api/chats';
    req.method = 'POST';
    req.headers = { host: '127.0.0.1', 'content-type': 'application/json' };
    let statusCode = null;
    let bodyText = '';
    const done = new Promise(resolve => {
      const res = {
        destroyed: false,
        headersSent: false,
        writableEnded: false,
        setTimeout() {},
        setHeader() {},
        once() {},
        off() {},
        writeHead(status) {
          statusCode = status;
          res.headersSent = true;
        },
        end(data) {
          bodyText += data ? Buffer.from(data).toString('utf8') : '';
          res.writableEnded = true;
          resolve();
        },
        destroy() {
          res.destroyed = true;
          resolve();
        }
      };
      server.emit('request', req, res);
    });

    // Write partial body and never end it, then advance timer by 15000ms
    req.write('{"deviceId":"');
    await Promise.resolve();
    t.mock.timers.tick(15000);
    await done;

    assert.equal(statusCode, 408);
    assert.match(bodyText, /超时/);
  } finally {
    t.mock.timers.reset();
    server.closeTaskStreams?.();
    await conv.drain();
  }
});

test('TTS LRU cache serves repeated short texts without upstream calls and emits X-TTS-Playback-Rate header for DashScope', async () => {
  const cfg = parseVoiceConfig({
    VOICE_PROVIDER: 'dashscope',
    VOICE_API_KEY: 'sk-test-dashscope',
    VOICE_TTS_MODEL: 'qwen-tts',
    VOICE_TTS_VOICE: 'Cherry',
    VOICE_TTS_SPEED: '1.25'
  });
  assert.equal(cfg.tts.speed, 1.25);

  let upstreamCalls = 0;
  const mockWav = createValidWavBuffer(128);
  const voiceClient = createVoiceClient(cfg, {
    fetch: async () => {
      upstreamCalls += 1;
      return Response.json({ output: { audio: { data: mockWav.toString('base64') } } });
    }
  });
  const voice = createVoiceService({
    config: cfg,
    voiceClient,
    loadCatalog: async () => createDynamicCatalog()
  });
  const srv = await startServer({ voice });
  try {
    const r1 = await srv.fetch('/api/voice/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '已生成巡检确认卡，请核对后说出确认下发或取消本次下发。' })
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-tts-playback-rate'), '1.25');
    assert.equal(upstreamCalls, 1);

    const r2 = await srv.fetch('/api/voice/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '已生成巡检确认卡，请核对后说出确认下发或取消本次下发。' })
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-tts-playback-rate'), '1.25');
    assert.equal(upstreamCalls, 1, 'second identical short TTS request must hit LRU cache');
  } finally {
    await srv.close();
  }
});

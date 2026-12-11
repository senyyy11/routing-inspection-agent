import assert from 'node:assert/strict';
import test from 'node:test';
import { createMetrics } from '../harness/metrics.js';
import { parseVoiceConfig } from '../backend/config.js';
import {
  VoiceError,
  createVoiceClient,
  isAllowedAudioDownloadUrl
} from '../llm/voice-client.js';

function createSampleWavBuffer() {
  const buf = Buffer.alloc(48);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(40, 4);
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
  buf.writeUInt32LE(4, 40);
  return buf;
}

test('VoiceError assigns expected codes and HTTP statuses', () => {
  const expected = [
    ['VOICE_DISABLED', 503],
    ['VOICE_BUSY', 429],
    ['VOICE_AUDIO_TOO_LARGE', 413],
    ['VOICE_INVALID_INPUT', 400],
    ['VOICE_TIMEOUT', 504],
    ['VOICE_UPSTREAM_AUTH', 502],
    ['VOICE_UPSTREAM_RATE_LIMIT', 429],
    ['VOICE_UPSTREAM_ERROR', 502]
  ];
  for (const [code, status] of expected) {
    const err = new VoiceError(code);
    assert.equal(err.name, 'VoiceError');
    assert.equal(err.code, code);
    assert.equal(err.status, status);
    assert.ok(err.message.length > 0);
  }
});

test('createVoiceClient enforces disabled, empty, oversized, and invalid input guards without invoking fetch', async () => {
  let fetchCalled = false;
  const mockFetch = async () => {
    fetchCalled = true;
    return Response.json({ text: 'unused' });
  };

  const disabledClient = createVoiceClient(parseVoiceConfig({}), { fetch: mockFetch });
  assert.equal(disabledClient.isAsrEnabled(), false);
  assert.equal(disabledClient.isTtsEnabled(), false);

  await assert.rejects(
    () => disabledClient.transcribe({ audioBuffer: createSampleWavBuffer() }),
    err => err instanceof VoiceError && err.code === 'VOICE_DISABLED' && err.status === 503
  );
  await assert.rejects(
    () => disabledClient.synthesize({ text: '你好' }),
    err => err instanceof VoiceError && err.code === 'VOICE_DISABLED' && err.status === 503
  );
  assert.equal(fetchCalled, false);

  const mockCfg = parseVoiceConfig({
    VOICE_PROVIDER: 'mock',
    VOICE_ASR_MAX_BYTES: '65536',
    VOICE_TTS_MAX_CHARS: '50'
  });
  const enabledClient = createVoiceClient(mockCfg, { fetch: mockFetch });
  assert.equal(enabledClient.isAsrEnabled(), true);
  assert.equal(enabledClient.isTtsEnabled(), true);

  await assert.rejects(
    () => enabledClient.transcribe({ audioBuffer: Buffer.alloc(0) }),
    err => err instanceof VoiceError && err.code === 'VOICE_INVALID_INPUT' && err.status === 400
  );
  await assert.rejects(
    () => enabledClient.transcribe({ audioBuffer: Buffer.alloc(65537) }),
    err => err instanceof VoiceError && err.code === 'VOICE_AUDIO_TOO_LARGE' && err.status === 413
  );
  await assert.rejects(
    () => enabledClient.synthesize({ text: '   ' }),
    err => err instanceof VoiceError && err.code === 'VOICE_INVALID_INPUT' && err.status === 400
  );
  await assert.rejects(
    () => enabledClient.synthesize({ text: '字'.repeat(51) }),
    err => err instanceof VoiceError && err.code === 'VOICE_INVALID_INPUT' && err.status === 400
  );
  await assert.rejects(
    () => enabledClient.synthesize({ text: '你好', format: 'opus' }),
    err => err instanceof VoiceError && err.code === 'VOICE_INVALID_INPUT' && err.status === 400
  );
  assert.equal(fetchCalled, false);
});

test('isAllowedAudioDownloadUrl blocks SSRF vectors and requires allowlisted public hosts', () => {
  const allowed = 'https://openspeech.bytedance.com';
  assert.equal(isAllowedAudioDownloadUrl('https://openspeech.bytedance.com/tmp/out.mp3', allowed), true);
  assert.equal(isAllowedAudioDownloadUrl('https://cdn.openspeech.bytedance.com/a.wav', [allowed, '*.openspeech.bytedance.com']), true);

  // Missing allowlist, unlisted hosts, non-http(s), credentials
  assert.equal(isAllowedAudioDownloadUrl('https://openspeech.bytedance.com/tmp/out.mp3', ''), false);
  assert.equal(isAllowedAudioDownloadUrl('https://evil.example/a.wav', allowed), false);
  assert.equal(isAllowedAudioDownloadUrl('https://openspeech.bytedance.com.evil.com/a.wav', allowed), false);
  assert.equal(isAllowedAudioDownloadUrl('https://openspeech.bytedance.com:8443/a.wav', allowed), false);
  assert.equal(isAllowedAudioDownloadUrl('file:///etc/passwd', allowed), false);
  assert.equal(isAllowedAudioDownloadUrl('ftp://openspeech.bytedance.com/a.wav', allowed), false);
  assert.equal(isAllowedAudioDownloadUrl('data:audio/wav;base64,AA==', allowed), false);
  assert.equal(isAllowedAudioDownloadUrl('https://user:pass@openspeech.bytedance.com/a.wav', allowed), false);

  // Private/loopback/link-local/CGNAT/unspecified IPv4 & hostnames even if passed in allowlist
  const blockedUrls = [
    'http://localhost/a.wav',
    'http://sub.localhost/a.wav',
    'http://device.local/a.wav',
    'http://meta.internal/a.wav',
    'http://127.0.0.1/a.wav',
    'http://127.0.1.1/a.wav',
    'http://10.0.0.1/a.wav',
    'http://172.16.0.1/a.wav',
    'http://172.31.255.254/a.wav',
    'http://192.168.1.10/a.wav',
    'http://169.254.169.254/latest/meta-data/',
    'http://0.0.0.0/a.wav',
    'http://100.64.0.1/a.wav',
    'http://100.127.255.254/a.wav',
    'http://2130706433/a.wav',
    'http://0x7f000001/a.wav',
    'http://[::1]/a.wav',
    'http://[::]/a.wav',
    'http://[fc00::1]/a.wav',
    'http://[fd12::1]/a.wav',
    'http://[fe80::1]/a.wav',
    'http://[::ffff:127.0.0.1]/a.wav',
    'http://[::ffff:10.0.0.1]/a.wav',
    'http://[::ffff:169.254.169.254]/a.wav',
    'http://[::ffff:0:127.0.0.1]/a.mp3',
    'http://[::ffff:0:169.254.169.254]/a.mp3',
    'http://[2001:0:7f00:1::1]/a.mp3',
    'http://[64:ff9b:1::127.0.0.1]/a.mp3'
  ];

  for (const url of blockedUrls) {
    const parsed = new URL(url);
    assert.equal(
      isAllowedAudioDownloadUrl(url, `${parsed.protocol}//${parsed.host}`),
      false,
      `expected SSRF guard to block ${url}`
    );
  }

  // Reject https -> http protocol downgrade when allowlist entry specifies scheme
  assert.equal(isAllowedAudioDownloadUrl('http://openspeech.bytedance.com/a.mp3', 'https://openspeech.bytedance.com'), false);
  assert.equal(isAllowedAudioDownloadUrl('http://openspeech.bytedance.com:443/a.mp3', 'https://openspeech.bytedance.com'), false);
  assert.equal(isAllowedAudioDownloadUrl('http://openspeech.bytedance.com:8443/a.mp3', 'https://openspeech.bytedance.com:8443'), false);
  assert.equal(isAllowedAudioDownloadUrl('https://openspeech.bytedance.com:8443/a.mp3', 'https://openspeech.bytedance.com:8443'), true);
});

test('mock adapter produces configured or neutral text and valid 16kHz mono RIFF/WAVE audio', async () => {
  const metrics = createMetrics();
  const customMock = createVoiceClient(
    parseVoiceConfig({ VOICE_PROVIDER: 'mock', VOICE_ASR_MOCK_TEXT: '测试转写结果' }),
    { metrics }
  );

  const asrRes = await customMock.transcribe({ audioBuffer: createSampleWavBuffer() });
  assert.equal(asrRes.text, '测试转写结果');
  assert.equal(asrRes.provider, 'mock');
  assert.equal(asrRes.latencyMs >= 0, true);

  const defaultMock = createVoiceClient(parseVoiceConfig({ VOICE_PROVIDER: 'mock' }), { metrics });
  const defaultAsr = await defaultMock.transcribe({ audioBuffer: createSampleWavBuffer() });
  assert.ok(defaultAsr.text.length > 0);

  const ttsRes = await defaultMock.synthesize({ text: '系统准备就绪' });
  assert.equal(ttsRes.contentType, 'audio/wav');
  assert.equal(ttsRes.provider, 'mock');
  assert.ok(Buffer.isBuffer(ttsRes.audioBuffer));
  assert.equal(ttsRes.audioBuffer.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(ttsRes.audioBuffer.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(ttsRes.audioBuffer.subarray(12, 16).toString('ascii'), 'fmt ');
  assert.equal(ttsRes.audioBuffer.readUInt16LE(20), 1); // PCM
  assert.equal(ttsRes.audioBuffer.readUInt16LE(22), 1); // mono
  assert.equal(ttsRes.audioBuffer.readUInt32LE(24), 16000); // 16kHz
  assert.equal(ttsRes.audioBuffer.readUInt16LE(34), 16); // 16-bit
  assert.equal(ttsRes.audioBuffer.subarray(36, 40).toString('ascii'), 'data');
  assert.equal(ttsRes.audioBuffer.readUInt32LE(40), ttsRes.audioBuffer.length - 44);

  const snap = metrics.snapshot();
  assert.equal(snap.voice.asr.calls, 2);
  assert.equal(snap.voice.asr.success, 2);
  assert.equal(snap.voice.tts.calls, 1);
  assert.equal(snap.voice.tts.chars, 6);
});

test('openai-compat adapter handles FormData ASR and binary TTS for mp3/wav', async () => {
  const requests = [];
  const mockFetch = async (url, init) => {
    requests.push({ url, init });
    if (String(url).endsWith('/audio/transcriptions')) {
      return Response.json({ text: '  查看设备状态  ' });
    }
    return new Response(Uint8Array.from([0x49, 0x44, 0x33, 0x04]), {
      status: 200,
      headers: { 'Content-Type': 'application/octet-stream' }
    });
  };

  const cfg = parseVoiceConfig({
    VOICE_PROVIDER: 'openai-compat',
    VOICE_BASE_URL: 'https://voice.example.com/v1/',
    VOICE_API_KEY: 'sk-openai-secret',
    VOICE_ASR_MODEL: 'whisper-1',
    VOICE_TTS_MODEL: 'tts-1',
    VOICE_TTS_VOICE: 'alloy'
  });
  const metrics = createMetrics();
  const client = createVoiceClient(cfg, { fetch: mockFetch, metrics });

  const asr = await client.transcribe({
    audioBuffer: createSampleWavBuffer(),
    mimeType: 'audio/wav; codecs=pcm',
    hotwordPrompt: '术语[设备状态]'
  });
  assert.equal(asr.text, '查看设备状态');
  assert.equal(asr.provider, 'openai-compat');
  assert.equal(asr.model, 'whisper-1');

  const asrReq = requests[0];
  assert.equal(asrReq.url, 'https://voice.example.com/v1/audio/transcriptions');
  assert.equal(asrReq.init.redirect, 'error');
  assert.equal(asrReq.init.headers.Authorization, 'Bearer sk-openai-secret');
  assert.ok(asrReq.init.body instanceof FormData);
  assert.equal(asrReq.init.body.get('model'), 'whisper-1');
  assert.equal(asrReq.init.body.get('language'), 'zh');
  assert.equal(asrReq.init.body.get('prompt'), '术语[设备状态]');
  assert.ok(asrReq.init.body.get('file') instanceof Blob);

  const ttsMp3 = await client.synthesize({ text: '播报一段测试文本' });
  assert.equal(ttsMp3.contentType, 'audio/mpeg');
  assert.deepEqual(ttsMp3.audioBuffer, Buffer.from([0x49, 0x44, 0x33, 0x04]));

  const ttsMp3Req = requests[1];
  assert.equal(ttsMp3Req.url, 'https://voice.example.com/v1/audio/speech');
  assert.equal(ttsMp3Req.init.redirect, 'error');
  assert.deepEqual(JSON.parse(ttsMp3Req.init.body), {
    model: 'tts-1',
    input: '播报一段测试文本',
    voice: 'alloy',
    response_format: 'mp3'
  });

  const ttsWav = await client.synthesize({ text: '导出 WAV', format: 'wav', voice: 'nova' });
  assert.equal(ttsWav.contentType, 'audio/wav');
  assert.equal(JSON.parse(requests[2].init.body).response_format, 'wav');
  assert.equal(JSON.parse(requests[2].init.body).voice, 'nova');
});

test('volcengine adapter sends X-Api-* headers, maps status codes, and handles Base64/binary/URL TTS safely', async () => {
  const requests = [];
  const mockAudioBytes = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x01, 0x02]);
  let mode = 'asr-ok';

  const mockFetch = async (url, init) => {
    requests.push({ url, init });
    if (mode === 'asr-ok') {
      return new Response(JSON.stringify({ result: { text: '识别成功文本' } }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Status-Code': '20000000'
        }
      });
    }
    if (mode === 'asr-auth-header') {
      return new Response(JSON.stringify({ message: 'bad secret' }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Status-Code': '45000010',
          'X-Api-Message': 'invalid app key'
        }
      });
    }
    if (mode === 'asr-rate-header') {
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Status-Code': '45000029'
        }
      });
    }
    if (mode === 'tts-base64') {
      return new Response(
        JSON.stringify({ code: 3000, data: Buffer.from(mockAudioBytes).toString('base64') }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (mode === 'tts-binary') {
      return new Response(mockAudioBytes, {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' }
      });
    }
    if (mode === 'tts-url-ok') {
      if (String(url).includes('/api/v1/tts')) {
        return Response.json({
          code: 3000,
          audio_url: 'https://openspeech.bytedance.com/tmp/generated.wav'
        });
      }
      return new Response(mockAudioBytes, {
        status: 200,
        headers: { 'Content-Type': 'audio/wav' }
      });
    }
    if (mode === 'tts-url-ssrf') {
      return Response.json({
        code: 3000,
        audio_url: 'http://127.0.0.1/internal.wav'
      });
    }
    if (mode === 'tts-url-evil') {
      return Response.json({
        code: 3000,
        audio_url: 'https://evil.example/steal.wav'
      });
    }
    if (mode === 'tts-url-file') {
      return Response.json({
        code: 3000,
        audio_url: 'file:///etc/passwd'
      });
    }
    if (mode === 'tts-url-redirect') {
      if (String(url).includes('/api/v1/tts')) {
        return Response.json({
          code: 3000,
          audio_url: 'https://openspeech.bytedance.com/tmp/redir.mp3'
        });
      }
      return new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/x' } });
    }
    return new Response(null, { status: 500 });
  };

  const cfg = parseVoiceConfig({
    VOICE_PROVIDER: 'volcengine',
    VOICE_APP_ID: 'volc-app-secret',
    VOICE_ACCESS_KEY: 'volc-ak-secret',
    VOICE_ASR_RESOURCE_ID: 'volc.bigasr.auc_turbo',
    VOICE_TTS_RESOURCE_ID: 'volc.service_type.10029',
    VOICE_TTS_CLUSTER: 'volcano_tts',
    VOICE_ASR_MODEL: 'bigmodel',
    VOICE_TTS_VOICE: 'zh_female_test'
  });
  const client = createVoiceClient(cfg, { fetch: mockFetch });

  // ASR success
  const asr = await client.transcribe({
    audioBuffer: createSampleWavBuffer(),
    hotwordPrompt: '术语[设备]'
  });
  assert.equal(asr.text, '识别成功文本');
  const asrReq = requests[0];
  assert.equal(asrReq.url, 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash');
  assert.equal(asrReq.init.redirect, 'error');
  assert.equal(asrReq.init.headers['X-Api-App-Key'], 'volc-app-secret');
  assert.equal(asrReq.init.headers['X-Api-Access-Key'], 'volc-ak-secret');
  assert.equal(asrReq.init.headers['X-Api-Resource-Id'], 'volc.bigasr.auc_turbo');
  assert.ok(asrReq.init.headers['X-Api-Request-Id']);
  const asrBody = JSON.parse(asrReq.init.body);
  assert.equal(asrBody.audio.format, 'wav');
  assert.equal(asrBody.audio.data, createSampleWavBuffer().toString('base64'));
  assert.equal(asrBody.request.enable_itn, true);
  assert.equal(asrBody.request.enable_punc, true);
  assert.equal(asrBody.request.corpus.context, '术语[设备]');

  // X-Api-Status-Code auth & rate limit mapping without secret leakage
  mode = 'asr-auth-header';
  await assert.rejects(
    () => client.transcribe({ audioBuffer: createSampleWavBuffer() }),
    err =>
      err instanceof VoiceError &&
      err.code === 'VOICE_UPSTREAM_AUTH' &&
      err.status === 502 &&
      !err.message.includes('volc-app-secret') &&
      !err.message.includes('volc-ak-secret')
  );

  mode = 'asr-rate-header';
  await assert.rejects(
    () => client.transcribe({ audioBuffer: createSampleWavBuffer() }),
    err => err instanceof VoiceError && err.code === 'VOICE_UPSTREAM_RATE_LIMIT' && err.status === 429
  );

  // TTS Base64 mode
  requests.length = 0;
  mode = 'tts-base64';
  const ttsB64 = await client.synthesize({ text: '测试火山合成' });
  assert.deepEqual(ttsB64.audioBuffer, Buffer.from(mockAudioBytes));
  assert.equal(requests[0].init.headers.Authorization, 'Bearer;volc-ak-secret');
  assert.equal(requests[0].init.headers['X-Api-Resource-Id'], 'volc.service_type.10029');
  assert.equal(JSON.parse(requests[0].init.body).app.cluster, 'volcano_tts');

  // TTS binary stream mode
  mode = 'tts-binary';
  const ttsBin = await client.synthesize({ text: '二进制流' });
  assert.equal(ttsBin.contentType, 'audio/mpeg');
  assert.deepEqual(ttsBin.audioBuffer, Buffer.from(mockAudioBytes));

  // TTS allowed temporary URL download (redirect: 'error', no leaked auth headers)
  requests.length = 0;
  mode = 'tts-url-ok';
  const ttsUrl = await client.synthesize({ text: '临时链接下载' });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, 'https://openspeech.bytedance.com/tmp/generated.wav');
  assert.equal(requests[1].init.method, 'GET');
  assert.equal(requests[1].init.redirect, 'error');
  assert.equal(requests[1].init.headers, undefined);
  assert.equal(ttsUrl.contentType, 'audio/wav');
  assert.deepEqual(ttsUrl.audioBuffer, Buffer.from(mockAudioBytes));

  // SSRF URL rejections make ZERO secondary fetch calls
  for (const ssrfMode of ['tts-url-ssrf', 'tts-url-evil', 'tts-url-file']) {
    requests.length = 0;
    mode = ssrfMode;
    await assert.rejects(
      () => client.synthesize({ text: '拦截内网地址' }),
      err => err instanceof VoiceError && err.code === 'VOICE_UPSTREAM_ERROR' && err.status === 502
    );
    assert.equal(requests.length, 1, `SSRF mode ${ssrfMode} must not perform secondary fetch`);
  }

  // Redirect response on secondary download rejected
  mode = 'tts-url-redirect';
  await assert.rejects(
    () => client.synthesize({ text: '拦截重定向' }),
    err => err instanceof VoiceError && err.code === 'VOICE_UPSTREAM_ERROR' && err.status === 502
  );
});

test('voice client maps HTTP errors, timeouts, caller aborts, records metrics, and never leaks secrets', async () => {
  const secretKey = 'sk-super-secret-value';
  const cfg = parseVoiceConfig({
    VOICE_PROVIDER: 'openai-compat',
    VOICE_BASE_URL: 'https://internal-voice.example.com/v1',
    VOICE_API_KEY: secretKey,
    VOICE_ASR_MODEL: 'whisper-1',
    VOICE_TTS_MODEL: 'tts-1',
    VOICE_ASR_TIMEOUT_MS: '2000',
    VOICE_TTS_TIMEOUT_MS: '2000'
  });

  let behavior = '401';
  const mockFetch = async (_url, init) => {
    if (behavior === '401') return new Response(`unauthorized ${secretKey}`, { status: 401 });
    if (behavior === '403') return new Response('forbidden', { status: 403 });
    if (behavior === '429') return new Response('rate limit', { status: 429 });
    if (behavior === '500') return new Response('server error', { status: 500 });
    if (behavior === 'timeout') {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    }
    if (behavior === 'abort-wait') {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          reject(init.signal.reason ?? new DOMException('Aborted', 'AbortError'));
        });
      });
    }
    return Response.json({ text: 'ok' });
  };

  const metrics = createMetrics();
  const client = createVoiceClient(cfg, { fetch: mockFetch, metrics });

  for (const [b, code, status] of [
    ['401', 'VOICE_UPSTREAM_AUTH', 502],
    ['403', 'VOICE_UPSTREAM_AUTH', 502],
    ['429', 'VOICE_UPSTREAM_RATE_LIMIT', 429],
    ['500', 'VOICE_UPSTREAM_ERROR', 502],
    ['timeout', 'VOICE_TIMEOUT', 504]
  ]) {
    behavior = b;
    await assert.rejects(
      () => client.transcribe({ audioBuffer: createSampleWavBuffer() }),
      err =>
        err instanceof VoiceError &&
        err.code === code &&
        err.status === status &&
        !err.message.includes(secretKey) &&
        !err.message.includes('internal-voice.example.com')
    );
  }

  behavior = 'timeout';
  await assert.rejects(
    () => client.synthesize({ text: '超时测试' }),
    err => err instanceof VoiceError && err.code === 'VOICE_TIMEOUT' && err.status === 504
  );

  // Caller abort is not misclassified as VOICE_TIMEOUT
  behavior = 'abort-wait';
  const ac = new AbortController();
  const pending = client.transcribe({ audioBuffer: createSampleWavBuffer(), signal: ac.signal });
  ac.abort(new DOMException('user cancelled', 'AbortError'));
  await assert.rejects(
    () => pending,
    err => !(err instanceof VoiceError && err.code === 'VOICE_TIMEOUT') && err.name === 'AbortError'
  );

  const snap = metrics.snapshot();
  assert.equal(snap.voice.asr.calls, 6);
  assert.equal(snap.voice.asr.errors, 6);
  assert.deepEqual(snap.voice.asr.errorCodes, {
    VOICE_ABORTED: 1,
    VOICE_TIMEOUT: 1,
    VOICE_UPSTREAM_AUTH: 2,
    VOICE_UPSTREAM_ERROR: 1,
    VOICE_UPSTREAM_RATE_LIMIT: 1
  });
  assert.equal(snap.voice.tts.calls, 1);
  assert.equal(snap.voice.tts.errors, 1);
  assert.deepEqual(snap.voice.tts.errorCodes, { VOICE_TIMEOUT: 1 });
});

test('voice client classifies body-streaming timeouts as VOICE_TIMEOUT and rejects non-audio TTS responses', async () => {
  // 1. Body-streaming timeout during response.json() and response.arrayBuffer()
  const openAiCfg = parseVoiceConfig({
    VOICE_PROVIDER: 'openai-compat',
    VOICE_BASE_URL: 'https://voice.example.com/v1',
    VOICE_API_KEY: 'sk-test',
    VOICE_ASR_MODEL: 'whisper-1',
    VOICE_TTS_MODEL: 'tts-1',
    VOICE_ASR_TIMEOUT_MS: '2000',
    VOICE_TTS_TIMEOUT_MS: '2000'
  });

  const makeHangingBodyResponse = (init, contentType) => ({
    ok: true,
    status: 200,
    headers: new Headers(contentType ? { 'Content-Type': contentType } : {}),
    json: () =>
      new Promise((_resolve, reject) => {
        if (init.signal.aborted) {
          reject(init.signal.reason ?? new DOMException('The operation timed out.', 'TimeoutError'));
          return;
        }
        init.signal.addEventListener('abort', () => {
          reject(init.signal.reason ?? new DOMException('The operation timed out.', 'TimeoutError'));
        });
      }),
    arrayBuffer: () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))
  });

  let streamMode = 'json-timeout-direct';
  const streamMetrics = createMetrics();
  const streamClient = createVoiceClient(openAiCfg, {
    metrics: streamMetrics,
    fetch: async (_url, init) => {
      if (streamMode === 'json-timeout-direct') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'Content-Type': 'application/json' }),
          json: () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))
        };
      }
      if (streamMode === 'arraybuffer-timeout') {
        return makeHangingBodyResponse(init, 'audio/mpeg');
      }
      if (streamMode === 'tts-non-audio-json') {
        return new Response(JSON.stringify({ error: 'bad' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (streamMode === 'tts-non-audio-html') {
        return new Response('<html>error</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' }
        });
      }
      if (streamMode === 'tts-omitted-ct') {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          arrayBuffer: async () => Uint8Array.from([0x49, 0x44, 0x33]).buffer
        };
      }
      return makeHangingBodyResponse(init, 'application/json');
    }
  });

  await assert.rejects(
    () => streamClient.transcribe({ audioBuffer: createSampleWavBuffer() }),
    err => err instanceof VoiceError && err.code === 'VOICE_TIMEOUT' && err.status === 504
  );

  // Caller abort during pending response.json() stays VOICE_ABORTED (not VOICE_TIMEOUT)
  const callerAc = new AbortController();
  streamMode = 'hanging-json';
  const callerAbortPromise = streamClient.transcribe({
    audioBuffer: createSampleWavBuffer(),
    signal: callerAc.signal
  });
  callerAc.abort(new DOMException('user cancelled body read', 'AbortError'));
  await assert.rejects(
    () => callerAbortPromise,
    err => !(err instanceof VoiceError && err.code === 'VOICE_TIMEOUT') && err.name === 'AbortError'
  );

  // Real AbortSignal.timeout firing during pending response.json() classifies as VOICE_TIMEOUT (504)
  const fastTimeoutCfg = {
    ...openAiCfg,
    asr: { ...openAiCfg.asr, timeoutMs: 25 },
    tts: { ...openAiCfg.tts, timeoutMs: 25 }
  };
  const fastTimeoutClient = createVoiceClient(fastTimeoutCfg, {
    metrics: streamMetrics,
    fetch: async (_url, init) => makeHangingBodyResponse(init, 'application/json')
  });
  await assert.rejects(
    () => fastTimeoutClient.transcribe({ audioBuffer: createSampleWavBuffer() }),
    err => err instanceof VoiceError && err.code === 'VOICE_TIMEOUT' && err.status === 504
  );

  streamMode = 'arraybuffer-timeout';
  await assert.rejects(
    () => streamClient.synthesize({ text: '流式超时测试' }),
    err => err instanceof VoiceError && err.code === 'VOICE_TIMEOUT' && err.status === 504
  );

  // Non-audio 200 OK on openai-compat TTS must reject with 502 VOICE_UPSTREAM_ERROR
  for (const nonAudioMode of ['tts-non-audio-json', 'tts-non-audio-html']) {
    streamMode = nonAudioMode;
    await assert.rejects(
      () => streamClient.synthesize({ text: '非音频响应测试' }),
      err => err instanceof VoiceError && err.code === 'VOICE_UPSTREAM_ERROR' && err.status === 502
    );
  }

  // Omitted Content-Type on openai-compat TTS continues using fallback contentTypeForFormat
  streamMode = 'tts-omitted-ct';
  const omittedCtRes = await streamClient.synthesize({ text: '省略响应头测试', format: 'wav' });
  assert.equal(omittedCtRes.contentType, 'audio/wav');
  assert.deepEqual(omittedCtRes.audioBuffer, Buffer.from([0x49, 0x44, 0x33]));

  const streamSnap = streamMetrics.snapshot();
  assert.equal(streamSnap.voice.asr.errorCodes.VOICE_TIMEOUT, 2);
  assert.equal(streamSnap.voice.asr.errorCodes.VOICE_ABORTED, 1);
  assert.equal(streamSnap.voice.tts.errorCodes.VOICE_TIMEOUT, 1);
  assert.equal(streamSnap.voice.tts.errorCodes.VOICE_UPSTREAM_ERROR, 2);

  // 2. Volcengine body-streaming timeout & secondary audio_url non-audio Content-Type rejection
  const volcCfg = parseVoiceConfig({
    VOICE_PROVIDER: 'volcengine',
    VOICE_APP_ID: 'app-id',
    VOICE_ACCESS_KEY: 'access-key'
  });
  let volcMode = 'asr-json-timeout';
  const volcClient = createVoiceClient(volcCfg, {
    fetch: async url => {
      if (volcMode === 'asr-json-timeout') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'Content-Type': 'application/json', 'X-Api-Status-Code': '20000000' }),
          json: () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))
        };
      }
      if (volcMode === 'tts-json-timeout') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'Content-Type': 'application/json' }),
          json: () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))
        };
      }
      if (volcMode === 'tts-dl-html') {
        if (String(url).includes('/api/v1/tts')) {
          return Response.json({
            code: 3000,
            audio_url: 'https://openspeech.bytedance.com/tmp/err.mp3'
          });
        }
        return new Response('<html>not audio</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' }
        });
      }
      if (volcMode === 'tts-dl-timeout') {
        if (String(url).includes('/api/v1/tts')) {
          return Response.json({
            code: 3000,
            audio_url: 'https://openspeech.bytedance.com/tmp/slow.mp3'
          });
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'Content-Type': 'audio/mpeg' }),
          arrayBuffer: () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))
        };
      }
      return Response.json({});
    }
  });

  await assert.rejects(
    () => volcClient.transcribe({ audioBuffer: createSampleWavBuffer() }),
    err => err instanceof VoiceError && err.code === 'VOICE_TIMEOUT' && err.status === 504
  );

  volcMode = 'tts-json-timeout';
  await assert.rejects(
    () => volcClient.synthesize({ text: '火山 JSON 超时' }),
    err => err instanceof VoiceError && err.code === 'VOICE_TIMEOUT' && err.status === 504
  );

  volcMode = 'tts-dl-html';
  await assert.rejects(
    () => volcClient.synthesize({ text: '二次下载非音频' }),
    err => err instanceof VoiceError && err.code === 'VOICE_UPSTREAM_ERROR' && err.status === 502
  );

  volcMode = 'tts-dl-timeout';
  await assert.rejects(
    () => volcClient.synthesize({ text: '二次下载超时' }),
    err => err instanceof VoiceError && err.code === 'VOICE_TIMEOUT' && err.status === 504
  );
});

test('dashscope adapter handles qwen3-asr-flash (top-level asr_options), qwen3-tts-flash (base64 & aliyuncs URL proxy), SSRF guard, and error codes', async () => {
  const cfg = parseVoiceConfig({
    DASHSCOPE_API_KEY: 'sk-dash-secret',
    VOICE_ASR_MODEL: 'qwen3-asr-flash',
    VOICE_TTS_MODEL: 'qwen3-tts-flash',
    VOICE_TTS_VOICE: 'Cherry'
  });
  const metrics = createMetrics();
  const requests = [];
  let mode = 'asr-ok';

  const client = createVoiceClient(cfg, {
    metrics,
    fetch: async (url, init = {}) => {
      requests.push({ url, init });
      if (mode === 'asr-ok') {
        return Response.json({
          choices: [{ message: { content: '  查看设备状态  ' } }]
        });
      }
      if (mode === 'asr-array-content') {
        return Response.json({
          choices: [{ message: { content: [{ type: 'text', text: '巡检' }, { type: 'text', text: '默认路线' }] } }]
        });
      }
      if (mode === 'asr-auth-code') {
        return Response.json({ code: 'InvalidApiKey', message: 'Invalid API-key provided.' });
      }
      if (mode === 'asr-rate-code') {
        return Response.json({ code: 'Throttling.RateQuota', message: 'Requests rate limit exceeded.' });
      }
      if (mode === 'tts-base64') {
        const wav = createSampleWavBuffer(80);
        return Response.json({
          output: { audio: { data: wav.toString('base64'), url: '' } }
        });
      }
      if (mode === 'tts-oss-url') {
        if (init.method === 'POST') {
          return Response.json({
            output: {
              audio: {
                data: '',
                url: 'http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/demo/out.wav?Expires=999999'
              }
            }
          });
        }
        return new Response(createSampleWavBuffer(96), {
          status: 200,
          headers: { 'Content-Type': 'audio/wav' }
        });
      }
      if (mode === 'tts-ssrf-loopback') {
        return Response.json({
          output: { audio: { data: '', url: 'http://127.0.0.1:8080/internal.wav' } }
        });
      }
      if (mode === 'tts-ssrf-evil') {
        return Response.json({
          output: { audio: { data: '', url: 'https://evil.example/a.wav' } }
        });
      }
      return Response.json({});
    }
  });

  // 1. ASR request shape & top-level asr_options (no extra_body)
  const asrRes = await client.transcribe({
    audioBuffer: createSampleWavBuffer(64),
    mimeType: 'audio/wav',
    hotwordPrompt: '设备[测试设备甲]'
  });
  assert.equal(asrRes.text, '查看设备状态');
  assert.equal(asrRes.provider, 'dashscope');
  assert.equal(asrRes.model, 'qwen3-asr-flash');
  assert.equal(requests[0].url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
  assert.equal(requests[0].init.headers.Authorization, 'Bearer sk-dash-secret');
  assert.equal(requests[0].init.redirect, 'error');
  const asrBody = JSON.parse(requests[0].init.body);
  assert.equal(asrBody.model, 'qwen3-asr-flash');
  assert.equal(asrBody.stream, false);
  assert.equal(asrBody.extra_body, undefined);
  assert.deepEqual(asrBody.asr_options, { language: 'zh', enable_itn: true });
  assert.equal(asrBody.messages[0].role, 'system');
  assert.deepEqual(asrBody.messages[0].content, [{ type: 'text', text: '设备[测试设备甲]' }]);
  assert.equal(asrBody.messages[1].role, 'user');
  assert.equal(asrBody.messages[1].content[0].type, 'input_audio');
  assert.ok(asrBody.messages[1].content[0].input_audio.data.startsWith('data:audio/wav;base64,'));

  // 2. ASR array content extraction
  mode = 'asr-array-content';
  const asrArr = await client.transcribe({ audioBuffer: createSampleWavBuffer(64) });
  assert.equal(asrArr.text, '巡检默认路线');

  // 3. DashScope payload auth & throttling error mapping
  mode = 'asr-auth-code';
  await assert.rejects(
    () => client.transcribe({ audioBuffer: createSampleWavBuffer(64) }),
    err => err instanceof VoiceError && err.code === 'VOICE_UPSTREAM_AUTH' && err.status === 502 && !err.message.includes('sk-dash-secret')
  );
  mode = 'asr-rate-code';
  await assert.rejects(
    () => client.transcribe({ audioBuffer: createSampleWavBuffer(64) }),
    err => err instanceof VoiceError && err.code === 'VOICE_UPSTREAM_RATE_LIMIT' && err.status === 429
  );

  // 4. TTS inline base64 mode & payload shape
  requests.length = 0;
  mode = 'tts-base64';
  const ttsB64 = await client.synthesize({ text: '巡检任务已就绪。' });
  assert.equal(ttsB64.contentType, 'audio/wav');
  assert.equal(ttsB64.provider, 'dashscope');
  assert.equal(ttsB64.model, 'qwen3-tts-flash');
  assert.equal(ttsB64.audioBuffer.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(requests[0].url, 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation');
  const ttsBody = JSON.parse(requests[0].init.body);
  assert.deepEqual(ttsBody, {
    model: 'qwen3-tts-flash',
    input: { text: '巡检任务已就绪。', voice: 'Cherry', language_type: 'Chinese' }
  });

  // 5. TTS OSS URL proxy download with redirect:'error'
  requests.length = 0;
  mode = 'tts-oss-url';
  const ttsUrl = await client.synthesize({ text: '正在播报。' });
  assert.equal(ttsUrl.contentType, 'audio/wav');
  assert.equal(ttsUrl.audioBuffer.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(ttsUrl.audioBuffer.length, createSampleWavBuffer(96).length);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].init.method, 'GET');
  assert.equal(requests[1].init.redirect, 'error');

  // 6. TTS SSRF blocks loopback & non-allowlisted external hosts
  requests.length = 0;
  mode = 'tts-ssrf-loopback';
  await assert.rejects(
    () => client.synthesize({ text: '阻止内网地址' }),
    err => err instanceof VoiceError && err.code === 'VOICE_UPSTREAM_ERROR' && err.status === 502
  );
  assert.equal(requests.length, 1);

  requests.length = 0;
  mode = 'tts-ssrf-evil';
  await assert.rejects(
    () => client.synthesize({ text: '阻止未知外域' }),
    err => err instanceof VoiceError && err.code === 'VOICE_UPSTREAM_ERROR' && err.status === 502
  );
  assert.equal(requests.length, 1);

  // 7. DashScope TTS rejects explicit mp3 override
  await assert.rejects(
    () => client.synthesize({ text: '不支持mp3', format: 'mp3' }),
    err => err instanceof VoiceError && err.code === 'VOICE_INVALID_INPUT' && err.status === 400
  );

  const snap = metrics.snapshot().voice;
  assert.equal(snap.asr.byProvider.dashscope, 4);
  assert.equal(snap.tts.byProvider.dashscope, 4);
});

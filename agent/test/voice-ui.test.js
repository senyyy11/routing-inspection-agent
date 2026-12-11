import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'esbuild';
import {
  downsampleTo16k,
  encodeWav16kMono,
  computeRms,
  isSilentPcm,
  createVoiceRecorder
} from '../ui/voice-recorder.js';
import {
  sanitizeForSpeech,
  buildCardSpeechPrompt,
  splitSpeechSentences,
  createVoicePlayer
} from '../ui/voice-player.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const agentRoot = resolve(testDir, '..');

async function loadJsxModule(relativePath) {
  const entryPath = resolve(agentRoot, relativePath);
  const result = await build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: 'esm',
    jsx: 'automatic',
    plugins: [{
      name: 'resolve-bare-react-to-file-url',
      setup(buildApi) {
        buildApi.onResolve({ filter: /^react(-dom)?(\/.*)?$/ }, args => ({
          path: import.meta.resolve(args.path),
          external: true
        }));
      }
    }]
  });
  const code = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  return import(dataUrl);
}

const messageMod = await loadJsxModule('ui/message.jsx');
const chatMod = await loadJsxModule('ui/chat.jsx');

const { Message } = messageMod;
const {
  Thread,
  VoiceControls,
  DEFAULT_VOICE_CONFIG,
  formatRecordingDuration,
  appendRecognizedDraft,
  readAutoTtsPreference
} = chatMod;

function readAscii(bytes, offset, length) {
  return String.fromCharCode(...bytes.slice(offset, offset + length));
}

function createSine(sampleRate, durationSec, freq = 440, amplitude = 0.5) {
  const length = Math.round(sampleRate * durationSec);
  const samples = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    samples[i] = amplitude * Math.sin((2 * Math.PI * freq * i) / sampleRate);
  }
  return samples;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('downsampleTo16k and encodeWav16kMono generate valid 16kHz 16-bit mono RIFF/WAVE bytes', () => {
  const sine48 = createSine(48000, 1.0, 440, 0.5);
  const down48 = downsampleTo16k(sine48, 48000);
  assert.equal(down48.length, 16000);

  const sine44 = createSine(44100, 1.0, 440, 0.5);
  const down44 = downsampleTo16k(sine44, 44100);
  assert.equal(down44.length, 16000);

  const passthrough = downsampleTo16k(new Float32Array([0.25, Number.NaN, -0.5]), 16000);
  assert.deepEqual([...passthrough], [0.25, 0, -0.5]);
  assert.equal(downsampleTo16k(new Float32Array(0), 48000).length, 0);
  assert.throws(() => downsampleTo16k(sine48, 0), RangeError);
  assert.throws(() => downsampleTo16k(sine48, Number.NaN), RangeError);

  const wav = encodeWav16kMono(sine48, 48000);
  const expectedDataBytes = 16000 * 2;
  assert.equal(wav.length, 44 + expectedDataBytes);
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);

  assert.equal(readAscii(wav, 0, 4), 'RIFF');
  assert.equal(view.getUint32(4, true), 36 + expectedDataBytes);
  assert.equal(readAscii(wav, 8, 4), 'WAVE');
  assert.equal(readAscii(wav, 12, 4), 'fmt ');
  assert.equal(view.getUint32(16, true), 16);
  assert.equal(view.getUint16(20, true), 1);
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint32(28, true), 32000);
  assert.equal(view.getUint16(32, true), 2);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(readAscii(wav, 36, 4), 'data');
  assert.equal(view.getUint32(40, true), expectedDataBytes);

  // Verify sample clamping and NaN handling
  const extremeWav = encodeWav16kMono(new Float32Array([2.5, -2.5, Number.NaN]), 16000);
  const extremeView = new DataView(extremeWav.buffer, extremeWav.byteOffset, extremeWav.byteLength);
  assert.equal(extremeView.getInt16(44, true), 32767);
  assert.equal(extremeView.getInt16(46, true), -32768);
  assert.equal(extremeView.getInt16(48, true), 0);
});

test('computeRms and isSilentPcm enforce minDurationMs=400 and rmsThreshold=0.004', () => {
  assert.equal(computeRms(new Float32Array(0)), 0);
  assert.equal(isSilentPcm(new Float32Array(0), { durationMs: 1000 }), true);

  const loud = createSine(16000, 0.5, 440, 0.3);
  assert.ok(computeRms(loud) > 0.15);
  assert.equal(isSilentPcm(loud, { durationMs: 399 }), true);
  assert.equal(isSilentPcm(loud, { durationMs: 400 }), false);

  const quietNoise = new Float32Array(8000).fill(0.001);
  assert.equal(isSilentPcm(quietNoise, { durationMs: 1000 }), true);
});

test('createVoiceRecorder handles security, permission errors, ScriptProcessor fallback, 60s auto-stop, and cleanup', async () => {
  // 1. Insecure context check
  const insecureRecorder = createVoiceRecorder({
    isSecureContext: false,
    getMediaDevices: () => { throw new Error('should not call getMediaDevices'); }
  });
  await assert.rejects(() => insecureRecorder.start(), /HTTPS/);

  // 2. Missing mediaDevices
  const unsupportedRecorder = createVoiceRecorder({
    isSecureContext: true,
    getMediaDevices: () => null
  });
  await assert.rejects(() => unsupportedRecorder.start(), /不支持麦克风/);

  // 3. NotAllowedError & NotFoundError Chinese mappings
  const deniedRecorder = createVoiceRecorder({
    isSecureContext: true,
    getMediaDevices: () => ({
      async getUserMedia() {
        const err = new Error('denied');
        err.name = 'NotAllowedError';
        throw err;
      }
    })
  });
  await assert.rejects(() => deniedRecorder.start(), /未获得麦克风权限/);

  const notFoundRecorder = createVoiceRecorder({
    isSecureContext: true,
    getMediaDevices: () => ({
      async getUserMedia() {
        const err = new Error('missing');
        err.name = 'NotFoundError';
        throw err;
      }
    })
  });
  await assert.rejects(() => notFoundRecorder.start(), /未检测到麦克风音频输入设备/);

  // 4. ScriptProcessor fallback with zero-gain GainNode & manual stop
  let trackStopped = false;
  let ctxClosed = false;
  let sourceDisconnected = false;
  let processorDisconnected = false;
  let gainNodeRef = null;
  let scriptProcessorRef = null;

  const recorder = createVoiceRecorder({
    isSecureContext: true,
    getMediaDevices: () => ({
      async getUserMedia() {
        return {
          getTracks: () => [{ stop: () => { trackStopped = true; } }]
        };
      }
    }),
    createAudioContext: () => ({
      sampleRate: 48000,
      state: 'suspended',
      destination: { kind: 'dest' },
      async resume() { this.state = 'running'; },
      async close() { ctxClosed = true; },
      createMediaStreamSource() {
        return {
          connect() {},
          disconnect() { sourceDisconnected = true; }
        };
      },
      createGain() {
        gainNodeRef = {
          gain: { value: 1 },
          connect() {},
          disconnect() {}
        };
        return gainNodeRef;
      },
      createScriptProcessor() {
        scriptProcessorRef = {
          onaudioprocess: null,
          connect() {},
          disconnect() { processorDisconnected = true; }
        };
        return scriptProcessorRef;
      }
    })
  });

  await recorder.start();
  assert.equal(recorder.isRecording(), true);
  assert.equal(gainNodeRef.gain.value, 0);

  // Feed 0.5s of audible 48kHz audio and simulate >=400ms recording duration
  const chunk = createSine(48000, 0.5, 440, 0.4);
  scriptProcessorRef.onaudioprocess({
    inputBuffer: { getChannelData: () => chunk }
  });
  await new Promise(resolve => setTimeout(resolve, 420));

  const manualResult = await recorder.stop();
  assert.equal(recorder.isRecording(), false);
  assert.equal(manualResult.reason, 'manual');
  assert.equal(manualResult.silent, false);
  assert.equal(readAscii(manualResult.wavBytes, 0, 4), 'RIFF');
  assert.equal(trackStopped, true);
  assert.equal(ctxClosed, true);
  assert.equal(sourceDisconnected, true);
  assert.equal(processorDisconnected, true);
  assert.equal(await recorder.stop(), null);

  // 5. Auto-stop on maxDurationSec + cancel cleanup even if disconnect throws
  const ticks = [];
  let autoResult = null;
  let autoTrackStopped = false;
  let autoCtxClosed = false;
  const autoRecorder = createVoiceRecorder({
    isSecureContext: true,
    maxDurationSec: 0.06,
    warnRemainingSec: 10,
    onTick: t => ticks.push(t),
    onAutoStop: r => { autoResult = r; },
    getMediaDevices: () => ({
      async getUserMedia() {
        return { getTracks: () => [{ stop: () => { autoTrackStopped = true; } }] };
      }
    }),
    createAudioContext: () => ({
      sampleRate: 16000,
      state: 'running',
      destination: {},
      async close() { autoCtxClosed = true; },
      createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
      createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }),
      createScriptProcessor: () => ({ onaudioprocess: null, connect() {}, disconnect() {} })
    })
  });

  await autoRecorder.start();
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.ok(autoResult, 'onAutoStop should fire when maxDurationSec elapses');
  assert.equal(autoResult.reason, 'max_duration');
  assert.ok(ticks.some(t => t.warning === true));
  assert.equal(autoRecorder.isRecording(), false);
  assert.equal(autoTrackStopped, true);
  assert.equal(autoCtxClosed, true);

  // 6. cancel() discards audio, suppresses onAutoStop, and releases resources even if disconnect throws
  let cancelAutoFired = false;
  let cancelTrackStopped = false;
  let cancelCtxClosed = false;
  const cancelRecorder = createVoiceRecorder({
    isSecureContext: true,
    maxDurationSec: 0.08,
    onAutoStop: () => { cancelAutoFired = true; },
    getMediaDevices: () => ({
      async getUserMedia() {
        return { getTracks: () => [{ stop: () => { cancelTrackStopped = true; } }] };
      }
    }),
    createAudioContext: () => ({
      sampleRate: 16000,
      state: 'running',
      destination: {},
      async close() { cancelCtxClosed = true; },
      createMediaStreamSource: () => ({
        connect() {},
        disconnect() { throw new Error('disconnect boom'); }
      }),
      createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }),
      createScriptProcessor: () => ({
        onaudioprocess: null,
        connect() {},
        disconnect() { throw new Error('processor disconnect boom'); }
      })
    })
  });

  await cancelRecorder.start();
  await cancelRecorder.cancel();
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(cancelRecorder.isRecording(), false);
  assert.equal(cancelAutoFired, false);
  assert.equal(cancelTrackStopped, true);
  assert.equal(cancelCtxClosed, true);

  // 7. Mid-start cancel cancel race guard
  const gate = deferred();
  let midTrackStopped = false;
  let midCtxCreated = false;
  const midRecorder = createVoiceRecorder({
    isSecureContext: true,
    getMediaDevices: () => ({
      async getUserMedia() {
        await gate.promise;
        return { getTracks: () => [{ stop: () => { midTrackStopped = true; } }] };
      }
    }),
    createAudioContext: () => {
      midCtxCreated = true;
      return { sampleRate: 16000, close: async () => {} };
    }
  });
  const startPromise = midRecorder.start();
  await midRecorder.cancel();
  gate.resolve();
  await startPromise;
  assert.equal(midRecorder.isRecording(), false);
  assert.equal(midTrackStopped, true);
  assert.equal(midCtxCreated, false);

  // 8. AudioWorklet capture path & Blob URL revocation
  const origWorkletNode = globalThis.AudioWorkletNode;
  const origCreateObjUrl = globalThis.URL.createObjectURL;
  const origRevokeObjUrl = globalThis.URL.revokeObjectURL;
  let createdBlobUrl = null;
  let revokedBlobUrl = null;
  let workletInstance = null;
  globalThis.URL.createObjectURL = () => {
    createdBlobUrl = 'blob:mock-worklet';
    return createdBlobUrl;
  };
  globalThis.URL.revokeObjectURL = url => {
    revokedBlobUrl = url;
  };
  globalThis.AudioWorkletNode = class {
    constructor() {
      this.port = { onmessage: null };
      workletInstance = this;
    }
    connect() {}
    disconnect() {}
  };
  try {
    const workletRecorder = createVoiceRecorder({
      isSecureContext: true,
      getMediaDevices: () => ({
        async getUserMedia() {
          return { getTracks: () => [{ stop() {} }] };
        }
      }),
      createAudioContext: () => ({
        sampleRate: 16000,
        state: 'running',
        destination: {},
        audioWorklet: {
          async addModule(url) {
            assert.equal(url, 'blob:mock-worklet');
          }
        },
        async close() {},
        createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
        createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} })
      })
    });
    await workletRecorder.start();
    workletInstance.port.onmessage({ data: createSine(16000, 0.5, 440, 0.3) });
    await new Promise(resolve => setTimeout(resolve, 420));
    const workletRes = await workletRecorder.stop();
    assert.equal(workletRes.silent, false);
    assert.equal(createdBlobUrl, 'blob:mock-worklet');
    assert.equal(revokedBlobUrl, 'blob:mock-worklet');
  } finally {
    globalThis.AudioWorkletNode = origWorkletNode;
    globalThis.URL.createObjectURL = origCreateObjUrl;
    globalThis.URL.revokeObjectURL = origRevokeObjUrl;
  }
});

test('sanitizeForSpeech removes Markdown, code blocks, links, URLs, and extra punctuation', () => {
  assert.equal(sanitizeForSpeech(null), '');
  assert.equal(sanitizeForSpeech('   \n  '), '');

  const raw = [
    '# 巡检状态汇报',
    '> 来自测试设备',
    '已完成 **一号点位** 巡检任务，详情见 [巡检报告](https://example.com/report.pdf) 。',
    '辅助参考：https://internal.local/logs?id=123',
    '```json',
    '{"device":"dog-001","temp":42}',
    '```',
    '- 设备编号 `dog-001` 状态正常！！',
    '![巡检截图](https://example.com/img.png)'
  ].join('\n');

  const clean = sanitizeForSpeech(raw);
  assert.ok(!clean.includes('```'));
  assert.ok(!clean.includes('"temp":42'));
  assert.ok(!clean.includes('`'));
  assert.ok(!clean.includes('https://'));
  assert.ok(!clean.includes('# '));
  assert.ok(!clean.includes('**'));
  assert.ok(clean.includes('巡检状态汇报'));
  assert.ok(clean.includes('一号点位'));
  assert.ok(clean.includes('巡检报告'));
  assert.ok(clean.includes('巡检截图'));
  assert.ok(clean.includes('dog-001'));
  assert.ok(!clean.includes('！！'));
});

test('buildCardSpeechPrompt covers all card kinds and expiry/state checks', () => {
  const now = 1000000;
  assert.equal(buildCardSpeechPrompt(null, { now }), '');
  assert.equal(buildCardSpeechPrompt({ kind: 'submit', state: 'confirmed', expiresAt: now + 5000 }, { now }), '');
  assert.equal(buildCardSpeechPrompt({ kind: 'submit', state: 'proposed', expiresAt: now - 1 }, { now }), '');

  const normalSubmit = buildCardSpeechPrompt({ kind: 'submit', state: 'proposed', expiresAt: now + 5000 }, { now });
  assert.match(normalSubmit, /确认下发/);
  assert.match(normalSubmit, /取消本次下发/);

  const preemptSubmit = buildCardSpeechPrompt({ kind: 'submit', mayPreempt: true }, { now });
  assert.match(preemptSubmit, /确认打断并下发/);
  assert.match(preemptSubmit, /取消本次下发/);

  const unavailableSubmit = buildCardSpeechPrompt({
    kind: 'submit',
    device_state_at_confirm: { state: 'unavailable' }
  }, { now });
  assert.match(unavailableSubmit, /重新检查/);
  assert.match(unavailableSubmit, /取消本次下发/);

  const cancelPrompt = buildCardSpeechPrompt({ kind: 'cancel' }, { now });
  assert.match(cancelPrompt, /确认取消/);
  assert.match(cancelPrompt, /取消本次下发/);

  const schedulePrompt = buildCardSpeechPrompt({ kind: 'schedule' }, { now });
  assert.match(schedulePrompt, /确认规则/);
  assert.match(schedulePrompt, /取消本次下发/);
});

test('splitSpeechSentences merges short fragments, protects decimals/IPs, splits >80 on weak punct, and hard-cuts >120', () => {
  // Short fragment merged with next sentence
  const merged = splitSpeechSentences('好的。现在开始巡检一号点位。', { flush: false });
  assert.deepEqual(merged.sentences, ['好的。现在开始巡检一号点位。']);
  assert.equal(merged.remainder, '');

  // Decimal and IP addresses are not split
  const numeric = splitSpeechSentences('设备 IP 192.168.1.1 电压 35.6 千伏，温度正常。', { flush: false });
  assert.deepEqual(numeric.sentences, ['设备 IP 192.168.1.1 电压 35.6 千伏，温度正常。']);

  // >80 chars without strong punctuation splits at weak punctuation
  const longWeak = `${'巡检一号点位东侧区域设备状态'.repeat(3)}，${'巡检二号点位西侧区域设备状态'.repeat(3)}。`;
  const weakSplit = splitSpeechSentences(longWeak, { flush: true });
  assert.equal(weakSplit.sentences.length, 2);
  assert.ok(weakSplit.sentences[0].endsWith('，'));

  // >120 chars without any punctuation hard-cuts <=120 and respects surrogate pairs
  const noPunct = `${'巡'.repeat(119)}😀${'检'.repeat(20)}`;
  const hardSplit = splitSpeechSentences(noPunct, { flush: true });
  assert.ok(hardSplit.sentences.length >= 2);
  assert.ok(hardSplit.sentences[0].length <= 120);
  // Ensure surrogate pair wasn't torn in half
  const lastCharCode = hardSplit.sentences[0].charCodeAt(hardSplit.sentences[0].length - 1);
  assert.ok(!(lastCharCode >= 0xd800 && lastCharCode <= 0xdbff));

  // Flush drains short remainder
  const flushed = splitSpeechSentences('收到。', { flush: true });
  assert.deepEqual(flushed.sentences, ['收到。']);
  assert.equal(flushed.remainder, '');
});

test('createVoicePlayer speaks strictly final answer, ignores thinking/stage, avoids double-play, and appends card prompt once', async () => {
  const fetched = [];
  const stateEvents = [];
  const revoked = [];
  let urlSeq = 0;

  const player = createVoicePlayer({
    fetchAudio: async text => {
      fetched.push(text);
      return { text };
    },
    createObjectURL: blob => `blob:mock-${++urlSeq}-${blob.text}`,
    revokeObjectURL: url => revoked.push(url),
    createAudio: () => {
      const audio = {
        pause() {},
        onended: null,
        onerror: null,
        play() {
          queueMicrotask(() => audio.onended?.());
          return Promise.resolve();
        }
      };
      return audio;
    },
    onStateChange: s => stateEvents.push(s)
  });

  player.beginTurn('msg-1');
  player.onStreamEvent('stage', { text: '正在检索点位目录' });
  player.onStreamEvent('thinking_step', { id: 's1', kind: 'recall', title: '点位匹配' });
  player.onStreamEvent('thinking_delta', { text: '先查看一号点位历史任务状态。' });
  player.onStreamEvent('model_reply', {});
  player.onStreamEvent('task_dispatched', { taskId: 'T-1' });
  player.onStreamEvent('answer_delta', { text: '一号机器狗已完成准备，' });
  player.onStreamEvent('answer_delta', { text: '即将前往```json\n{"a":1}\n```一号点位。' });
  // Trailing legacy delta after answer_delta must be ignored
  player.onStreamEvent('delta', { text: '这是重复的兼容片段。' });
  player.onStreamEvent('answer_delta', { text: '请核对路线。' });

  player.onTurnDone({
    text: '一号机器狗已完成准备，即将前往一号点位。请核对路线。',
    card: { kind: 'submit', mayPreempt: true }
  }, 'msg-1');

  await new Promise(resolve => setTimeout(resolve, 40));

  assert.equal(fetched.length, 3);
  assert.equal(fetched[0], '一号机器狗已完成准备，即将前往 一号点位。');
  assert.equal(fetched[1], '请核对路线。');
  assert.match(fetched[2], /确认打断并下发/);
  assert.ok(!fetched.some(t => t.includes('先查看一号点位') || t.includes('正在检索') || t.includes('重复的兼容片段')));
  assert.equal(revoked.length, 3);
  assert.equal(player.isSpeaking(), false);
  assert.ok(stateEvents.some(s => s.speaking === true && s.speakingMessageId === 'msg-1'));
  assert.equal(stateEvents.at(-1).speaking, false);

  // Non-streaming fallback when no delta arrived
  fetched.length = 0;
  player.beginTurn('msg-2');
  player.onTurnDone({ text: '当前设备空闲，电量充足。' }, 'msg-2');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(fetched, ['当前设备空闲，电量充足。']);

  // Request cancelled must not speak
  fetched.length = 0;
  player.beginTurn('msg-3');
  player.onTurnDone({ text: '已取消。', requestCancelled: true }, 'msg-3');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(fetched, []);

  // setEnabled(false) suppresses streaming & done until re-enabled
  fetched.length = 0;
  player.setEnabled(false);
  assert.equal(player.isEnabled(), false);
  player.beginTurn('msg-4');
  player.onStreamEvent('answer_delta', { text: '不应该播报的流式内容。' });
  player.onTurnDone({ text: '不应该播报的完整内容。' }, 'msg-4');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(fetched, []);
  player.setEnabled(true);
  assert.equal(player.isEnabled(), true);
});

test('createVoicePlayer prefetches 1 sentence ahead and stop() aborts stale fetches against generation races', async () => {
  const fetchDeferreds = [];
  const fetchedTexts = [];
  const fetchSignals = [];
  const createdUrls = [];
  const revokedUrls = [];
  const audios = [];

  const player = createVoicePlayer({
    singleShotMaxChars: 0,
    prefetchAhead: 1,
    fetchAudio: (text, signal) => {
      fetchedTexts.push(text);
      fetchSignals.push(signal);
      const d = deferred();
      fetchDeferreds.push(d);
      return d.promise;
    },
    createObjectURL: blob => {
      const url = `blob:${createdUrls.length + 1}`;
      createdUrls.push({ url, blob });
      return url;
    },
    revokeObjectURL: url => revokedUrls.push(url),
    createAudio: url => {
      const audio = {
        url,
        paused: false,
        pause() { this.paused = true; },
        onended: null,
        onerror: null,
        play() { return Promise.resolve(); }
      };
      audios.push(audio);
      return audio;
    }
  });

  // 3 sentences: verify strict 1-sentence prefetch when singleShotMaxChars=0
  player.beginTurn('m-prefetch');
  player.onTurnDone({
    text: '第一句巡检状态正常，所有一号区域设备均处于空闲待命状态。第二句当前电量百分之八十六，温度与通信链路运行平稳。第三句请核对以上信息并确认是否继续下发本次巡检任务。'
  }, 'm-prefetch');

  await Promise.resolve();
  assert.deepEqual(fetchedTexts, [
    '第一句巡检状态正常，所有一号区域设备均处于空闲待命状态。',
    '第二句当前电量百分之八十六，温度与通信链路运行平稳。'
  ]);
  assert.equal(player.isSpeaking(), true);

  // Resolve S1 -> S1 starts playing, S3 still waits until S1 ends
  fetchDeferreds[0].resolve({ id: 1 });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(audios.length, 1);
  assert.equal(fetchedTexts.length, 2);

  // Finish S1 -> S2 plays and S3 prefetches
  audios[0].onended();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(fetchedTexts, [
    '第一句巡检状态正常，所有一号区域设备均处于空闲待命状态。',
    '第二句当前电量百分之八十六，温度与通信链路运行平稳。',
    '第三句请核对以上信息并确认是否继续下发本次巡检任务。'
  ]);
  assert.equal(revokedUrls.length, 1);

  // Now S2 is pending/playing; resolve S2, leave S3 pending, then stop() mid-flight!
  fetchDeferreds[1].resolve({ id: 2 });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(audios.length, 2);

  player.stop();
  assert.equal(player.isSpeaking(), false);
  assert.equal(player.getSpeakingMessageId(), null);
  assert.equal(audios[1].paused, true);
  assert.equal(fetchSignals[2].aborted, true);
  assert.equal(revokedUrls.length, 2);

  // Resolving stale aborted S3 fetch AFTER stop() must NEVER create/play audio!
  fetchDeferreds[2].resolve({ id: 3 });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(audios.length, 2);

  // Stopping mid-stream suppresses late onTurnDone for that turn
  const countBefore = fetchedTexts.length;
  player.beginTurn('m-suppress');
  player.onStreamEvent('answer_delta', { text: '正在输出前半句' });
  player.stop();
  player.onTurnDone({ text: '正在输出前半句，以及后半句。' }, 'm-suppress');
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(fetchedTexts.length, countBefore);

  // replayMessage stops current and replays message + active card only
  fetchedTexts.length = 0;
  player.replayMessage({
    id: 'msg-replay',
    text: '这是历史回复正文。',
    card: { kind: 'cancel', state: 'proposed', expiresAt: Date.now() + 30000 }
  });
  await Promise.resolve();
  assert.equal(player.isSpeaking(), true);
  assert.equal(player.getSpeakingMessageId(), 'msg-replay');
  assert.ok(fetchedTexts.length >= 1);
  assert.match(fetchedTexts.join(''), /这是历史回复正文。/);
  assert.match(fetchedTexts.join(''), /确认取消/);
  player.stop();

  // unlock() resumes suspended AudioContext
  let resumed = false;
  const origCtx = globalThis.AudioContext;
  globalThis.AudioContext = class {
    constructor() { this.state = 'suspended'; }
    async resume() { resumed = true; this.state = 'running'; }
  };
  try {
    player.unlock();
    assert.equal(resumed, true);
  } finally {
    globalThis.AudioContext = origCtx;
  }
});

test('Message SSR renders replay/stop controls only for completed assistant messages when ttsEnabled is true', () => {
  const baseProps = {
    pendingId: 'card-active',
    locationChoiceId: null,
    pendingRouteEditId: null,
    taskDraft: null,
    conversationDeviceId: 'dog-001',
    interpretationId: null,
    debug: false,
    fallback: null,
    disabled: false,
    confirmationDisabled: false,
    archived: false,
    taskById: new Map(),
    taskByDeviceId: new Map(),
    onChoice: () => {},
    onAction: () => {},
    onScope: () => {}
  };

  const assistantMsg = { id: '201', role: 'assistant', text: '巡检已完成。', streaming: false };
  const hiddenDefault = renderToStaticMarkup(createElement(Message, { ...baseProps, message: assistantMsg }));
  assert.ok(!hiddenDefault.includes('voice-replay'));

  const streamingHtml = renderToStaticMarkup(createElement(Message, {
    ...baseProps,
    ttsEnabled: true,
    message: { ...assistantMsg, streaming: true }
  }));
  assert.ok(!streamingHtml.includes('voice-replay'));

  const userHtml = renderToStaticMarkup(createElement(Message, {
    ...baseProps,
    ttsEnabled: true,
    message: { id: '200', role: 'user', text: '开始巡检' }
  }));
  assert.ok(!userHtml.includes('voice-replay'));

  const replayHtml = renderToStaticMarkup(createElement(Message, {
    ...baseProps,
    ttsEnabled: true,
    speakingMessageId: null,
    message: assistantMsg
  }));
  assert.ok(replayHtml.includes('voice-replay'));
  assert.ok(replayHtml.includes('重播'));

  const stopHtml = renderToStaticMarkup(createElement(Message, {
    ...baseProps,
    ttsEnabled: true,
    speakingMessageId: '201',
    message: assistantMsg
  }));
  assert.ok(stopHtml.includes('voice-replay--active'));
  assert.ok(stopHtml.includes('停止'));

  // Verify onReplay passes active card only when card.id === pendingId
  function findElement(node, predicate) {
    if (!node || typeof node !== 'object') return null;
    if (predicate(node)) return node;
    const children = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children];
    for (const child of children) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }

  let replayedPayload = null;
  const supersededTree = Message({
    ...baseProps,
    ttsEnabled: true,
    pendingId: 'card-active',
    message: { ...assistantMsg, card: { id: 'card-old', kind: 'submit' } },
    onReplay: msg => { replayedPayload = msg; }
  });
  const replayBtnSuperseded = findElement(supersededTree, el => el.type === 'button' && String(el.props?.className).includes('voice-replay'));
  replayBtnSuperseded.props.onClick();
  assert.equal(replayedPayload.card, undefined);

  const activeTree = Message({
    ...baseProps,
    ttsEnabled: true,
    pendingId: 'card-active',
    message: { ...assistantMsg, card: { id: 'card-active', kind: 'submit' } },
    onReplay: msg => { replayedPayload = msg; }
  });
  const replayBtnActive = findElement(activeTree, el => el.type === 'button' && String(el.props?.className).includes('voice-replay'));
  replayBtnActive.props.onClick();
  assert.equal(replayedPayload.card.id, 'card-active');
});

test('VoiceControls, Thread SSR, and chat helpers render cleanly in Node without DOM globals', () => {
  assert.equal(formatRecordingDuration(0), '00:00');
  assert.equal(formatRecordingDuration(65), '01:05');
  assert.equal(appendRecognizedDraft('', '去一号点位'), '去一号点位');
  assert.equal(appendRecognizedDraft('去一号点位', '执行巡检'), '去一号点位 执行巡检');
  assert.equal(appendRecognizedDraft('去一号点位 ', '执行巡检'), '去一号点位 执行巡检');
  assert.equal(readAutoTtsPreference(), true);

  const disabledHtml = renderToStaticMarkup(createElement(VoiceControls, {
    voiceConfig: DEFAULT_VOICE_CONFIG
  }));
  assert.equal(disabledHtml, '');

  const idleHtml = renderToStaticMarkup(createElement(VoiceControls, {
    voiceConfig: { enabled: true, asrEnabled: true, ttsEnabled: true, maxDurationSec: 60 },
    voiceState: 'idle',
    autoTts: true,
    speaking: false
  }));
  assert.ok(idleHtml.includes('自动播报 开'));
  assert.ok(idleHtml.includes('语音'));
  assert.ok(!idleHtml.includes('voice-stop'));

  const recordingWarningHtml = renderToStaticMarkup(createElement(VoiceControls, {
    voiceConfig: { enabled: true, asrEnabled: true, ttsEnabled: true, maxDurationSec: 60 },
    voiceState: 'recording',
    recordingTick: { elapsedSec: 52, remainingSec: 8, warning: true },
    autoTts: false,
    speaking: true
  }));
  assert.ok(recordingWarningHtml.includes('自动播报 关'));
  assert.ok(recordingWarningHtml.includes('停止播报'));
  assert.ok(recordingWarningHtml.includes('00:52'));
  assert.ok(recordingWarningHtml.includes('剩 8s · 点击发送'));

  const busyHtml = renderToStaticMarkup(createElement(VoiceControls, {
    voiceConfig: { enabled: true, asrEnabled: true, ttsEnabled: false, maxDurationSec: 60 },
    voiceState: 'transcribing'
  }));
  assert.ok(busyHtml.includes('识别中…'));
  assert.ok(busyHtml.includes('disabled=""'));

  const threadHtml = renderToStaticMarkup(createElement(Thread, {
    selection: { id: null, key: 'ssr-key' },
    device: { id: 'dog-001', name: '现场一号狗' },
    catalog: { devices: [{ id: 'dog-001', name: '现场一号狗' }], points: [] },
    modelName: 'test-model',
    disabled: false,
    debug: false,
    voiceConfig: { enabled: true, asrEnabled: true, ttsEnabled: true, maxDurationSec: 60, maxTextChars: 400 },
    autoTts: true,
    onUpdate: () => {},
    onCreated: () => {},
    onTaskChange: () => {}
  }));
  assert.ok(threadHtml.includes('现场一号狗'));
  assert.ok(threadHtml.includes('自动播报 开'));
  assert.ok(threadHtml.includes('语音'));
});

test('esbuild bundles ui/chat.jsx with zero errors/warnings and UI layer stays isolated from backend/harness/infra', async () => {
  const result = await build({
    entryPoints: [resolve(agentRoot, 'ui/chat.jsx')],
    bundle: true,
    write: false,
    jsx: 'automatic',
    minify: true
  });

  assert.equal(result.errors.length, 0);
  assert.equal(result.warnings.length, 0);
  const bundle = result.outputFiles[0].text;
  assert.ok(bundle.includes('/api/voice/config'));
  assert.ok(bundle.includes('/api/voice/asr'));
  assert.ok(bundle.includes('/api/voice/tts'));
  assert.ok(bundle.includes('inspection-voice-tts'));
  assert.ok(bundle.includes('max_duration'));
  assert.ok(bundle.includes('Escape'));

  const uiDir = resolve(agentRoot, 'ui');
  for (const name of readdirSync(uiDir)) {
    if (!['.js', '.jsx', '.mjs'].includes(extname(name))) continue;
    const src = readFileSync(resolve(uiDir, name), 'utf8');
    assert.doesNotMatch(src, /from\s+['"][^'"]*(?:backend|harness)\//, `${name} must not import backend/ or harness/`);
    assert.doesNotMatch(
      src,
      /from\s+['"](?:pg|pg-boss|mqtt|aedes|node:[^'"]+|http|https|net|esbuild)['"]/,
      `${name} must not import Node or infra packages`
    );
  }
});

test('createVoiceRecorder handles cancel during addModule rejection, rapid start/cancel/start, async cleanup cancel, and stop while pending', async () => {
  // 1. cancel() during pending AudioWorklet.addModule() rejection (no TypeError)
  const origWorkletNode = globalThis.AudioWorkletNode;
  const origCreateObjUrl = globalThis.URL.createObjectURL;
  const origRevokeObjUrl = globalThis.URL.revokeObjectURL;
  const addModuleGate = deferred();
  let scriptProcessorCalled = false;
  let revokedUrl = null;
  let workletTrackStopped = false;
  let workletCtxClosed = false;

  globalThis.URL.createObjectURL = () => 'blob:mock-worklet-cancel';
  globalThis.URL.revokeObjectURL = url => { revokedUrl = url; };
  globalThis.AudioWorkletNode = class {};
  try {
    const rec = createVoiceRecorder({
      isSecureContext: true,
      getMediaDevices: () => ({
        async getUserMedia() {
          return { getTracks: () => [{ stop: () => { workletTrackStopped = true; } }] };
        }
      }),
      createAudioContext: () => ({
        sampleRate: 16000,
        state: 'running',
        destination: {},
        audioWorklet: {
          addModule: () => addModuleGate.promise
        },
        async close() { workletCtxClosed = true; },
        createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
        createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }),
        createScriptProcessor: () => {
          scriptProcessorCalled = true;
          return { onaudioprocess: null, connect() {}, disconnect() {} };
        }
      })
    });

    const startP = rec.start();
    await new Promise(resolve => setTimeout(resolve, 10));
    await rec.cancel();
    addModuleGate.reject(new Error('worklet load failed'));
    await startP;

    assert.equal(scriptProcessorCalled, false);
    assert.equal(rec.isRecording(), false);
    assert.equal(workletTrackStopped, true);
    assert.equal(workletCtxClosed, true);
    assert.equal(revokedUrl, 'blob:mock-worklet-cancel');
  } finally {
    globalThis.AudioWorkletNode = origWorkletNode;
    globalThis.URL.createObjectURL = origCreateObjUrl;
    globalThis.URL.revokeObjectURL = origRevokeObjUrl;
  }

  // 2a. Rapid start() #1 -> cancel() -> start() #2: late getUserMedia #1 resolution must not clobber session #2
  const gum1 = deferred();
  const gum2 = deferred();
  let gumCall = 0;
  let stream1Stopped = false;
  let stream2Stopped = false;
  let ctx2Closed = false;

  const raceRec = createVoiceRecorder({
    isSecureContext: true,
    getMediaDevices: () => ({
      async getUserMedia() {
        gumCall++;
        if (gumCall === 1) {
          await gum1.promise;
          return { getTracks: () => [{ stop: () => { stream1Stopped = true; } }] };
        }
        await gum2.promise;
        return { getTracks: () => [{ stop: () => { stream2Stopped = true; } }] };
      }
    }),
    createAudioContext: () => ({
      sampleRate: 16000,
      state: 'running',
      destination: {},
      async close() { ctx2Closed = true; },
      createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
      createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }),
      createScriptProcessor: () => ({ onaudioprocess: null, connect() {}, disconnect() {} })
    })
  });

  const s1 = raceRec.start();
  await raceRec.cancel();
  const s2 = raceRec.start();
  gum2.resolve();
  await s2;
  assert.equal(raceRec.isRecording(), true);

  gum1.resolve();
  await s1;
  assert.equal(stream1Stopped, true);
  assert.equal(stream2Stopped, false);
  assert.equal(ctx2Closed, false);
  assert.equal(raceRec.isRecording(), true);
  await raceRec.cancel();
  assert.equal(stream2Stopped, true);
  assert.equal(ctx2Closed, true);

  // 2b. Rapid start() #1 -> cancel() -> start() #2: late getUserMedia #1 rejection must not clear session #2 starting lock
  const rej1 = deferred();
  const res2 = deferred();
  let lockGumCalls = 0;
  const lockRec = createVoiceRecorder({
    isSecureContext: true,
    getMediaDevices: () => ({
      async getUserMedia() {
        lockGumCalls++;
        if (lockGumCalls === 1) {
          await rej1.promise;
          throw new Error('stale rejection');
        }
        await res2.promise;
        return { getTracks: () => [{ stop() {} }] };
      }
    }),
    createAudioContext: () => ({
      sampleRate: 16000,
      state: 'running',
      destination: {},
      async close() {},
      createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
      createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }),
      createScriptProcessor: () => ({ onaudioprocess: null, connect() {}, disconnect() {} })
    })
  });

  const p1 = lockRec.start();
  await lockRec.cancel();
  const p2 = lockRec.start();
  rej1.reject(new Error('stale'));
  await p1;
  // Session #2 is still starting -> a 3rd start() call must be ignored (lockGumCalls stays 2)
  await lockRec.start();
  assert.equal(lockGumCalls, 2);
  res2.resolve();
  await p2;
  assert.equal(lockRec.isRecording(), true);
  await lockRec.cancel();

  // 3. cancel() during async ctx.close() in finish('max_duration') suppresses onAutoStop
  const closeGate = deferred();
  let autoStopFired = false;
  const autoCancelRec = createVoiceRecorder({
    isSecureContext: true,
    maxDurationSec: 0.04,
    onAutoStop: () => { autoStopFired = true; },
    getMediaDevices: () => ({
      async getUserMedia() {
        return { getTracks: () => [{ stop() {} }] };
      }
    }),
    createAudioContext: () => ({
      sampleRate: 16000,
      state: 'running',
      destination: {},
      async close() { await closeGate.promise; },
      createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
      createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }),
      createScriptProcessor: () => ({ onaudioprocess: null, connect() {}, disconnect() {} })
    })
  });

  await autoCancelRec.start();
  await new Promise(resolve => setTimeout(resolve, 65));
  await autoCancelRec.cancel();
  closeGate.resolve();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(autoStopFired, false);
  assert.equal(autoCancelRec.isRecording(), false);

  // 4. stop() while getUserMedia() is pending cancels startup cleanly and never goes isRecording() === true
  const stopGate = deferred();
  let pendingStopTrackStopped = false;
  let pendingStopCtxCreated = false;
  const pendingStopRec = createVoiceRecorder({
    isSecureContext: true,
    getMediaDevices: () => ({
      async getUserMedia() {
        await stopGate.promise;
        return { getTracks: () => [{ stop: () => { pendingStopTrackStopped = true; } }] };
      }
    }),
    createAudioContext: () => {
      pendingStopCtxCreated = true;
      return { sampleRate: 16000, close: async () => {} };
    }
  });

  const pendingStartP = pendingStopRec.start();
  const stopRes = await pendingStopRec.stop();
  assert.equal(stopRes, null);
  stopGate.resolve();
  await pendingStartP;
  assert.equal(pendingStopRec.isRecording(), false);
  assert.equal(pendingStopTrackStopped, true);
  assert.equal(pendingStopCtxCreated, false);
});

test('sanitizeForSpeech, createVoicePlayer, and Message handle nested/unclosed fences, turn ID promotion/isolation, deduplicated revokeUrl, and clientKey speaking state', async () => {
  // 5. sanitizeForSpeech strips unclosed and nested 4-backtick fences and ~~~ fences
  const unclosed = sanitizeForSpeech('请核对设备状态。\n```json\n{"temp": 42, "status": "ok"}');
  assert.equal(unclosed, '请核对设备状态。');

  const nested = sanitizeForSpeech('前文说明。\n````markdown\n```js\nconst secret = 123;\n```\n````\n后文总结。');
  assert.equal(nested, '前文说明。\n后文总结。');

  const tilde = sanitizeForSpeech('开始。\n~~~\nconst hidden = true;\n~~~\n结束。');
  assert.equal(tilde, '开始。\n结束。');

  // 6. Player: clientRequestId -> assistantMessageId suppression, Turn A -> Turn B isolation, and single revokeUrl
  const fetched = [];
  const revokedUrls = [];
  let urlSeq = 0;
  const player = createVoicePlayer({
    fetchAudio: async text => {
      fetched.push(text);
      return { text };
    },
    createObjectURL: () => `blob:test-${++urlSeq}`,
    revokeObjectURL: url => revokedUrls.push(url),
    createAudio: () => ({
      pause() {},
      onended: null,
      onerror: null,
      play() { return Promise.resolve(); }
    })
  });

  // 6a. beginTurn('client-uuid') -> onStreamEvent -> stop() -> onTurnDone(reply, '42', 'client-uuid') suppresses
  player.beginTurn('client-uuid');
  player.onStreamEvent('answer_delta', { text: '正在输出前半句' });
  player.stop();
  player.onTurnDone({
    text: '正在输出前半句，以及后半句。',
    card: { kind: 'submit', state: 'proposed' }
  }, '42', 'client-uuid');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(fetched.length, 0);

  // 6b. beginTurn('m-turn-A') -> onStreamEvent -> stop() -> onTurnDone(turnBReply, 'm-turn-B') isolates Turn A
  player.beginTurn('m-turn-A');
  player.onStreamEvent('answer_delta', { text: '这是A的半句话' });
  player.stop();
  player.onTurnDone({ text: '这是B的完整回复。' }, 'm-turn-B');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(fetched, ['这是B的完整回复。']);
  assert.equal(player.getSpeakingMessageId(), 'm-turn-B');

  // 6c. Stopping mid-playback revokes each objectUrl at most once
  player.stop();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(revokedUrls, ['blob:test-1']);

  // 7. Message SSR matches speakingMessageId against both message.id and message.clientKey
  const baseProps = {
    pendingId: null,
    locationChoiceId: null,
    pendingRouteEditId: null,
    taskDraft: null,
    conversationDeviceId: 'dog-001',
    interpretationId: null,
    debug: false,
    fallback: null,
    disabled: false,
    confirmationDisabled: false,
    archived: false,
    taskById: new Map(),
    taskByDeviceId: new Map(),
    onChoice: () => {},
    onAction: () => {},
    onScope: () => {},
    ttsEnabled: true
  };
  const finalizedMsg = { id: '42', clientKey: 'req-1', role: 'assistant', text: '巡检已完成。', streaming: false };
  const byClientKeyHtml = renderToStaticMarkup(createElement(Message, {
    ...baseProps,
    speakingMessageId: 'req-1',
    message: finalizedMsg
  }));
  assert.ok(byClientKeyHtml.includes('voice-replay--active'));
  assert.ok(byClientKeyHtml.includes('停止'));

  const byIdHtml = renderToStaticMarkup(createElement(Message, {
    ...baseProps,
    speakingMessageId: '42',
    message: finalizedMsg
  }));
  assert.ok(byIdHtml.includes('voice-replay--active'));
  assert.ok(byIdHtml.includes('停止'));
});

test('createClientId generates valid UUID v4 even when crypto.randomUUID is unavailable over HTTP', async () => {
  const { createClientId } = await loadJsxModule('ui/chat.jsx');
  const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  assert.equal(createClientId({ randomUUID: () => 'native-uuid-1' }), 'native-uuid-1');

  const viaGetRandomValues = createClientId({
    getRandomValues(arr) {
      for (let i = 0; i < arr.length; i++) arr[i] = (i * 17 + 5) & 0xff;
      return arr;
    }
  });
  assert.match(viaGetRandomValues, uuidV4);

  const viaMathFallback = createClientId(null);
  assert.match(viaMathFallback, uuidV4);
  assert.notEqual(viaGetRandomValues, viaMathFallback);
});

test('createVoicePlayer merges short replies into 1 TTS call, deduplicates card lead-in, and applies playbackRate', async () => {
  const fetched = [];
  const createdAudios = [];
  const player = createVoicePlayer({
    fetchAudio: async text => {
      fetched.push(text);
      return { blob: { text }, playbackRate: 1.25 };
    },
    createObjectURL: blob => `blob:${blob.text}`,
    revokeObjectURL: () => {},
    createAudio: () => {
      const audio = {
        playbackRate: 1,
        preservesPitch: false,
        pause() {},
        onended: null,
        onerror: null,
        play() {
          queueMicrotask(() => audio.onended?.());
          return Promise.resolve();
        }
      };
      createdAudios.push(audio);
      return audio;
    }
  });

  // 1. Generic "请核对巡检任务。" + submit card deduplicates to 1 single TTS call
  player.beginTurn('short-card');
  player.onTurnDone({
    text: '请核对巡检任务。',
    card: { kind: 'submit', state: 'proposed', expiresAt: Date.now() + 60000 }
  }, 'short-card');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(fetched.length, 1);
  assert.match(fetched[0], /^已生成巡检确认卡/);
  assert.doesNotMatch(fetched[0], /请核对巡检任务/);
  assert.equal(createdAudios[0].playbackRate, 1.25);
  assert.equal(createdAudios[0].preservesPitch, true);

  // 2. Short multi-sentence non-streaming reply (<=120 chars) merges into 1 single TTS call
  fetched.length = 0;
  player.beginTurn('short-multi');
  player.onTurnDone({
    text: '路线已确定，本次巡检要执行哪些检测任务？火情检测为机器狗默认全程开启项。'
  }, 'short-multi');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0], '路线已确定，本次巡检要执行哪些检测任务？火情检测为机器狗默认全程开启项。');
});

test('createVoicePlayer stops stale streamed audio and speaks final fallback text when reply.factFallback is true', async () => {
  const fetched = [];
  const audios = [];
  const player = createVoicePlayer({
    enabled: true,
    fetchAudio: async (text, signal) => {
      fetched.push(text);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 10);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new DOMException('aborted', 'AbortError'));
        }, { once: true });
      });
      return { blob: new Blob([text], { type: 'audio/wav' }), playbackRate: 1 };
    },
    createAudio: () => {
      const audio = {
        paused: false,
        play() {
          this._timer = setTimeout(() => {
            if (!this.paused) this.onended?.();
          }, 80);
          return Promise.resolve();
        },
        pause() {
          this.paused = true;
          clearTimeout(this._timer);
        }
      };
      audios.push(audio);
      return audio;
    }
  });

  player.beginTurn('fallback-turn');
  player.onStreamEvent('answer_delta', { text: '一号狗电量高达 99%，一切正常。' });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(fetched[0], '一号狗电量高达 99%，一切正常。');

  // Done arrives with factFallback: true -> stale playback stops, final fallback text is spoken instead
  player.onTurnDone({
    text: '根据已查到的信息：已查询一号狗状态：空闲，电量 86%。',
    factFallback: true
  }, 'fallback-turn');
  await new Promise(resolve => setTimeout(resolve, 35));

  assert.equal(audios[0]?.paused, true, 'stale streamed audio must be paused immediately');
  assert.equal(fetched.at(-1), '根据已查到的信息：已查询一号狗状态：空闲，电量 86%。');
});

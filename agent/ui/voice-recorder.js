const TARGET_SAMPLE_RATE = 16000;

export function downsampleTo16k(float32Samples, inputSampleRate) {
  if (!Number.isFinite(inputSampleRate) || inputSampleRate <= 0) {
    throw new RangeError('Invalid input sample rate.');
  }
  if (!float32Samples || float32Samples.length === 0) {
    return new Float32Array(0);
  }
  if (inputSampleRate === TARGET_SAMPLE_RATE) {
    const copy = new Float32Array(float32Samples.length);
    for (let i = 0; i < float32Samples.length; i++) {
      const s = float32Samples[i];
      copy[i] = Number.isFinite(s) ? s : 0;
    }
    return copy;
  }

  const outLength = Math.floor((float32Samples.length * TARGET_SAMPLE_RATE) / inputSampleRate);
  if (outLength <= 0) {
    return new Float32Array(0);
  }

  const output = new Float32Array(outLength);
  const ratio = inputSampleRate / TARGET_SAMPLE_RATE;
  const maxIdx = float32Samples.length - 1;
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const idx0 = Math.floor(pos);
    const idx1 = Math.min(idx0 + 1, maxIdx);
    const frac = pos - idx0;
    const s0 = Number.isFinite(float32Samples[idx0]) ? float32Samples[idx0] : 0;
    const s1 = Number.isFinite(float32Samples[idx1]) ? float32Samples[idx1] : 0;
    output[i] = s0 + (s1 - s0) * frac;
  }
  return output;
}

function writeAscii(view, offset, text) {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

export function encodeWav16kMono(float32Samples, inputSampleRate = TARGET_SAMPLE_RATE) {
  const mono16k = downsampleTo16k(float32Samples, inputSampleRate);
  const dataBytes = mono16k.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, TARGET_SAMPLE_RATE, true);
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataBytes, true);

  for (let i = 0; i < mono16k.length; i++) {
    let s = mono16k[i];
    if (!Number.isFinite(s)) s = 0;
    else if (s > 1) s = 1;
    else if (s < -1) s = -1;
    const int16 = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    view.setInt16(44 + i * 2, int16, true);
  }

  return new Uint8Array(buffer);
}

export function computeRms(float32Samples) {
  if (!float32Samples || float32Samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < float32Samples.length; i++) {
    const s = float32Samples[i];
    if (Number.isFinite(s)) sumSq += s * s;
  }
  return Math.sqrt(sumSq / float32Samples.length);
}

export function isSilentPcm(float32Samples, { durationMs, minDurationMs = 400, rmsThreshold = 0.004 } = {}) {
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs < minDurationMs) {
    return true;
  }
  if (!float32Samples || float32Samples.length === 0) {
    return true;
  }
  return computeRms(float32Samples) < rmsThreshold;
}

export function createVoiceRecorder({
  maxDurationSec = 60,
  warnRemainingSec = 10,
  onTick,
  onAutoStop,
  getMediaDevices,
  createAudioContext,
  isSecureContext
} = {}) {
  let recording = false;
  let starting = false;
  let stopping = false;
  let sessionToken = 0;
  let chunks = [];
  let sampleRate = TARGET_SAMPLE_RATE;
  let startedAt = 0;
  let stream = null;
  let audioContext = null;
  let sourceNode = null;
  let processorNode = null;
  let gainNode = null;
  let workletBlobUrl = null;
  let tickTimer = null;
  let maxTimer = null;
  let lastTickSec = -1;

  async function cleanup() {
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (maxTimer !== null) {
      clearTimeout(maxTimer);
      maxTimer = null;
    }
    try {
      if (processorNode) {
        if ('onaudioprocess' in processorNode) processorNode.onaudioprocess = null;
        if (processorNode.port) processorNode.port.onmessage = null;
        processorNode.disconnect?.();
      }
    } catch {
      // ignore disconnect failures during teardown
    } finally {
      processorNode = null;
    }

    try {
      sourceNode?.disconnect?.();
    } catch {
      // ignore disconnect failures during teardown
    } finally {
      sourceNode = null;
    }

    try {
      gainNode?.disconnect?.();
    } catch {
      // ignore disconnect failures during teardown
    } finally {
      gainNode = null;
    }

    if (stream) {
      try {
        for (const track of stream.getTracks?.() ?? []) {
          try {
            track.stop?.();
          } catch {
            // ensure remaining tracks still get stopped
          }
        }
      } finally {
        stream = null;
      }
    }

    if (workletBlobUrl) {
      try {
        URL?.revokeObjectURL?.(workletBlobUrl);
      } catch {
        // ignore revoke failures
      } finally {
        workletBlobUrl = null;
      }
    }

    recording = false;
    starting = false;

    if (audioContext) {
      const ctx = audioContext;
      audioContext = null;
      try {
        await ctx.close?.();
      } catch {
        // ignore close failures
      }
    }
  }

  async function finish(reason) {
    if (stopping) return null;
    if (starting && !recording) {
      if (reason === 'manual') {
        await cancel();
      }
      return null;
    }
    if (!recording) return null;
    const finishToken = sessionToken;
    stopping = true;
    recording = false;
    const durationMs = Math.max(0, Date.now() - startedAt);
    const capturedChunks = chunks;
    const capturedRate = sampleRate;
    chunks = [];
    try {
      await cleanup();
    } finally {
      if (finishToken === sessionToken) {
        stopping = false;
      }
    }
    if (finishToken !== sessionToken) {
      return null;
    }

    let totalLength = 0;
    for (const chunk of capturedChunks) totalLength += chunk.length;
    const merged = new Float32Array(totalLength);
    let offset = 0;
    for (const chunk of capturedChunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }

    const silent = isSilentPcm(merged, { durationMs });
    const wavBytes = encodeWav16kMono(merged, capturedRate);
    return { wavBytes, durationMs, silent, reason };
  }

  async function start() {
    if (recording || starting) return;
    starting = true;
    const token = ++sessionToken;
    chunks = [];
    lastTickSec = -1;

    const secure = typeof isSecureContext === 'boolean'
      ? isSecureContext
      : (typeof window !== 'undefined' && typeof window.isSecureContext === 'boolean'
        ? window.isSecureContext
        : (typeof globalThis.isSecureContext === 'boolean' ? globalThis.isSecureContext : true));
    if (!secure) {
      starting = false;
      throw new Error('当前页面未启用 HTTPS，浏览器禁止使用麦克风。');
    }

    const mediaDevices = typeof getMediaDevices === 'function'
      ? getMediaDevices()
      : (typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined);
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
      starting = false;
      throw new Error('当前浏览器不支持麦克风采集，或未在 HTTPS 安全上下文中打开页面。');
    }

    let acquiredStream;
    try {
      acquiredStream = await mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
    } catch (err) {
      if (token !== sessionToken) return;
      starting = false;
      const name = err?.name ?? '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        throw new Error('未获得麦克风权限，请在浏览器中允许访问麦克风。');
      }
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        throw new Error('未检测到麦克风音频输入设备，请检查手柄连接。');
      }
      throw new Error(err?.message || '无法打开麦克风，请检查设备与权限。');
    }

    if (token !== sessionToken) {
      try {
        for (const track of acquiredStream?.getTracks?.() ?? []) {
          try {
            track.stop?.();
          } catch {
            // ignore track stop failures on stale stream
          }
        }
      } catch {
        // ignore stale stream teardown failures
      }
      return;
    }
    stream = acquiredStream;

    try {
      const AudioCtx = typeof createAudioContext === 'function'
        ? null
        : (typeof window !== 'undefined' ? (window.AudioContext || window.webkitAudioContext) : globalThis.AudioContext);
      audioContext = typeof createAudioContext === 'function'
        ? createAudioContext()
        : (AudioCtx ? new AudioCtx() : null);
      if (!audioContext) {
        throw new Error('当前浏览器不支持 Web Audio 音频采集。');
      }
      if (audioContext.state === 'suspended' && typeof audioContext.resume === 'function') {
        await audioContext.resume();
      }
      if (token !== sessionToken || !audioContext) {
        return;
      }

      sampleRate = Number.isFinite(audioContext.sampleRate) && audioContext.sampleRate > 0
        ? audioContext.sampleRate
        : TARGET_SAMPLE_RATE;

      sourceNode = audioContext.createMediaStreamSource(stream);
      gainNode = typeof audioContext.createGain === 'function' ? audioContext.createGain() : null;
      if (gainNode?.gain) gainNode.gain.value = 0;

      const workletSource = `class VoiceCaptureProcessor extends AudioWorkletProcessor {
        process(inputs) {
          const input = inputs[0];
          if (input && input[0] && input[0].length > 0) {
            this.port.postMessage(new Float32Array(input[0]));
          }
          return true;
        }
      }
      registerProcessor('voice-capture-processor', VoiceCaptureProcessor);`;

      let usedWorklet = false;
      if (audioContext.audioWorklet
        && typeof audioContext.audioWorklet.addModule === 'function'
        && typeof AudioWorkletNode === 'function'
        && typeof Blob === 'function'
        && typeof URL?.createObjectURL === 'function') {
        let localBlobUrl = null;
        try {
          localBlobUrl = URL.createObjectURL(new Blob([workletSource], { type: 'application/javascript' }));
          workletBlobUrl = localBlobUrl;
          await audioContext.audioWorklet.addModule(localBlobUrl);
          if (token !== sessionToken || !audioContext) {
            if (localBlobUrl) {
              try { URL.revokeObjectURL(localBlobUrl); } catch {}
              if (workletBlobUrl === localBlobUrl) workletBlobUrl = null;
            }
            return;
          }
          const workletNode = new AudioWorkletNode(audioContext, 'voice-capture-processor');
          workletNode.port.onmessage = event => {
            if (!recording || stopping) return;
            const buf = event?.data;
            if (buf && buf.length > 0) chunks.push(new Float32Array(buf));
          };
          processorNode = workletNode;
          sourceNode.connect(workletNode);
          if (gainNode) {
            workletNode.connect(gainNode);
            gainNode.connect(audioContext.destination);
          } else if (audioContext.destination) {
            workletNode.connect(audioContext.destination);
          }
          usedWorklet = true;
        } catch {
          if (localBlobUrl) {
            try { URL.revokeObjectURL(localBlobUrl); } catch {}
            if (workletBlobUrl === localBlobUrl) workletBlobUrl = null;
          }
          if (token !== sessionToken || !audioContext) {
            return;
          }
        }
      }

      if (token !== sessionToken || !audioContext) {
        return;
      }

      if (!usedWorklet) {
        if (typeof audioContext.createScriptProcessor !== 'function') {
          throw new Error('当前浏览器不支持音频采集节点。');
        }
        const scriptNode = audioContext.createScriptProcessor(4096, 1, 1);
        scriptNode.onaudioprocess = event => {
          if (!recording || stopping) return;
          const input = event?.inputBuffer?.getChannelData?.(0);
          if (input && input.length > 0) chunks.push(new Float32Array(input));
        };
        processorNode = scriptNode;
        sourceNode.connect(scriptNode);
        if (gainNode) {
          scriptNode.connect(gainNode);
          gainNode.connect(audioContext.destination);
        } else if (audioContext.destination) {
          scriptNode.connect(audioContext.destination);
        }
      }

      if (token !== sessionToken || !audioContext) {
        return;
      }

      startedAt = Date.now();
      recording = true;
      starting = false;
      stopping = false;

      const triggerAutoStop = () => {
        void finish('max_duration').then(result => {
          if (result) onAutoStop?.(result);
        });
      };

      const emitTick = () => {
        if (!recording || stopping) return;
        const elapsedMs = Math.max(0, Date.now() - startedAt);
        const elapsedSec = Math.floor(elapsedMs / 1000);
        const remainingSec = Math.max(0, maxDurationSec - elapsedSec);
        const warning = remainingSec > 0 && remainingSec <= warnRemainingSec;
        if (elapsedSec !== lastTickSec) {
          lastTickSec = elapsedSec;
          onTick?.({ elapsedMs, elapsedSec, remainingSec, warning });
        }
        if (elapsedMs >= maxDurationSec * 1000) {
          triggerAutoStop();
        }
      };

      emitTick();
      tickTimer = setInterval(emitTick, 200);
      maxTimer = setTimeout(triggerAutoStop, Math.max(1, maxDurationSec * 1000));
    } catch (err) {
      if (token !== sessionToken) return;
      await cleanup();
      throw err;
    }
  }

  async function stop() {
    return finish('manual');
  }

  async function cancel() {
    sessionToken++;
    recording = false;
    starting = false;
    stopping = false;
    chunks = [];
    await cleanup();
  }

  return {
    start,
    stop,
    cancel,
    isRecording: () => recording
  };
}

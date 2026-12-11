import { VoiceError } from '../llm/voice-client.js';
import { buildVoiceHotwordPrompt, correctVoiceTranscript } from '../agent/semantic/voice-terminology.js';

const ALLOWED_ASR_MIME_TYPES = new Set([
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
  'audio/webm',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp3'
]);

const WAV_MIME_TYPES = new Set(['audio/wav', 'audio/wave', 'audio/x-wav']);

function normalizeAudioBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  return null;
}

function normalizeMimeType(mimeType) {
  if (typeof mimeType !== 'string') return '';
  return mimeType.split(';')[0].trim().toLowerCase();
}

function isValidWavHeader(buf) {
  return (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  );
}

function stripAsciiControlChars(text) {
  return text.replace(/[\u0000-\u001F\u007F]/g, '').trim();
}

const TTS_CACHE_MAX_ENTRIES = 100;
const TTS_CACHE_MAX_CHARS = 120;
const TTS_CACHE_MAX_BYTES = 20 * 1024 * 1024;
const TTS_CACHE_MAX_ITEM_BYTES = 2 * 1024 * 1024;

export function createVoiceService({ config = {}, voiceClient, loadCatalog, metrics } = {}) {
  let activeAsr = 0;
  let activeTts = 0;
  const ttsCache = new Map();
  let ttsCacheBytes = 0;

  const asrCfg = config?.asr ?? {};
  const ttsCfg = config?.tts ?? {};

  function getCachedTts(key) {
    const entry = ttsCache.get(key);
    if (!entry) return null;
    ttsCache.delete(key);
    ttsCache.set(key, entry);
    return entry;
  }

  function setCachedTts(key, entry) {
    if (!entry?.audioBuffer?.length || entry.audioBuffer.length > TTS_CACHE_MAX_ITEM_BYTES) return;
    if (ttsCache.has(key)) {
      ttsCacheBytes -= ttsCache.get(key).audioBuffer.length;
      ttsCache.delete(key);
    }
    ttsCache.set(key, entry);
    ttsCacheBytes += entry.audioBuffer.length;
    while (ttsCache.size > TTS_CACHE_MAX_ENTRIES || ttsCacheBytes > TTS_CACHE_MAX_BYTES) {
      const oldestKey = ttsCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = ttsCache.get(oldestKey);
      ttsCache.delete(oldestKey);
      ttsCacheBytes = Math.max(0, ttsCacheBytes - (oldest?.audioBuffer?.length ?? 0));
    }
  }

  const asrMaxBytes = Number.isFinite(asrCfg.maxBytes) && asrCfg.maxBytes > 0 ? asrCfg.maxBytes : 5242880;
  const asrTimeoutMs = Number.isFinite(asrCfg.timeoutMs) && asrCfg.timeoutMs > 0 ? asrCfg.timeoutMs : 20000;
  const ttsTimeoutMs = Number.isFinite(ttsCfg.timeoutMs) && ttsCfg.timeoutMs > 0 ? ttsCfg.timeoutMs : 15000;
  const maxAsrConcurrency = Number.isInteger(asrCfg.concurrency) && asrCfg.concurrency > 0 ? asrCfg.concurrency : 2;
  const maxTtsConcurrency = Number.isInteger(ttsCfg.concurrency) && ttsCfg.concurrency > 0 ? ttsCfg.concurrency : 4;
  const maxDurationSec = Number.isFinite(config?.maxDurationSec) ? config.maxDurationSec : 60;
  const maxTextChars = Number.isFinite(ttsCfg.maxChars) ? ttsCfg.maxChars : 400;

  function isAsrEnabled() {
    if (!config?.enabled || !asrCfg.enabled) return false;
    if (!voiceClient) return false;
    return typeof voiceClient.isAsrEnabled === 'function'
      ? Boolean(voiceClient.isAsrEnabled())
      : typeof voiceClient.transcribe === 'function';
  }

  function isTtsEnabled() {
    if (!config?.enabled || !ttsCfg.enabled) return false;
    if (!voiceClient) return false;
    return typeof voiceClient.isTtsEnabled === 'function'
      ? Boolean(voiceClient.isTtsEnabled())
      : typeof voiceClient.synthesize === 'function';
  }

  function isEnabled() {
    return isAsrEnabled() || isTtsEnabled();
  }

  function getPublicConfig() {
    const asrEnabled = isAsrEnabled();
    const ttsEnabled = isTtsEnabled();
    return {
      enabled: asrEnabled || ttsEnabled,
      asrEnabled,
      ttsEnabled,
      maxDurationSec,
      maxTextChars
    };
  }

  function recordAsrPreClientError(errorCode) {
    metrics?.recordVoiceAsr?.({
      latencyMs: 0,
      ok: false,
      provider: asrCfg.provider || 'unknown',
      errorCode
    });
  }

  function recordTtsPreClientError(errorCode, chars = 0) {
    metrics?.recordVoiceTts?.({
      latencyMs: 0,
      ok: false,
      provider: ttsCfg.provider || 'unknown',
      chars,
      errorCode
    });
  }

  async function transcribeAudio({ audioBuffer, mimeType = 'audio/wav', signal } = {}) {
    if (!isAsrEnabled()) {
      recordAsrPreClientError('VOICE_DISABLED');
      throw new VoiceError('VOICE_DISABLED', '当前未启用语音识别功能。', 503);
    }

    if (activeAsr >= maxAsrConcurrency) {
      recordAsrPreClientError('VOICE_BUSY');
      throw new VoiceError('VOICE_BUSY', '当前语音请求较多，请稍后重试。', 429);
    }

    activeAsr += 1;
    try {
      const buf = normalizeAudioBuffer(audioBuffer);
      if (!buf || buf.length === 0) {
        recordAsrPreClientError('VOICE_INVALID_INPUT');
        throw new VoiceError('VOICE_INVALID_INPUT', '音频内容不能为空。', 400);
      }

      if (asrMaxBytes && buf.length > asrMaxBytes) {
        recordAsrPreClientError('VOICE_AUDIO_TOO_LARGE');
        throw new VoiceError('VOICE_AUDIO_TOO_LARGE', '录音文件过大，请分段表述后重试。', 413);
      }

      const normalizedMime = normalizeMimeType(mimeType);
      if (!normalizedMime || !ALLOWED_ASR_MIME_TYPES.has(normalizedMime)) {
        recordAsrPreClientError('VOICE_INVALID_INPUT');
        throw new VoiceError('VOICE_INVALID_INPUT', '缺少或不支持的音频格式。', 400);
      }

      if (WAV_MIME_TYPES.has(normalizedMime) && !isValidWavHeader(buf)) {
        recordAsrPreClientError('VOICE_INVALID_INPUT');
        throw new VoiceError('VOICE_INVALID_INPUT', '无效的 WAV 音频文件头。', 400);
      }

      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      }

      let catalog;
      try {
        catalog = typeof loadCatalog === 'function'
          ? await loadCatalog()
          : (loadCatalog && typeof loadCatalog === 'object' ? loadCatalog : {});
      } catch (error) {
        recordAsrPreClientError(error?.code || 'VOICE_CATALOG_ERROR');
        throw error;
      }

      const safeCatalog = catalog && typeof catalog === 'object' ? catalog : {};
      const hotwordPrompt = buildVoiceHotwordPrompt(safeCatalog);

      // voiceClient records metrics for calls that reach it; do not double-record here.
      const result = await voiceClient.transcribe({
        audioBuffer: buf,
        mimeType: normalizedMime,
        hotwordPrompt,
        signal
      });

      const correctedResult = correctVoiceTranscript(result?.text ?? '', safeCatalog);
      return {
        text: correctedResult.text,
        rawText: correctedResult.rawText,
        corrected: correctedResult.corrected,
        corrections: correctedResult.corrections
      };
    } finally {
      activeAsr = Math.max(0, activeAsr - 1);
    }
  }

  async function synthesizeSpeech({ text, voice, format, signal } = {}) {
    if (!isTtsEnabled()) {
      recordTtsPreClientError('VOICE_DISABLED');
      throw new VoiceError('VOICE_DISABLED', '当前未启用语音播报功能。', 503);
    }

    if (activeTts >= maxTtsConcurrency) {
      recordTtsPreClientError('VOICE_BUSY');
      throw new VoiceError('VOICE_BUSY', '当前语音请求较多，请稍后重试。', 429);
    }

    activeTts += 1;
    try {
      if (typeof text !== 'string') {
        recordTtsPreClientError('VOICE_INVALID_INPUT');
        throw new VoiceError('VOICE_INVALID_INPUT', '播报文本必须是字符串。', 400);
      }

      const cleanedText = stripAsciiControlChars(text);
      if (!cleanedText) {
        recordTtsPreClientError('VOICE_INVALID_INPUT');
        throw new VoiceError('VOICE_INVALID_INPUT', '播报文本不能为空。', 400);
      }

      if (maxTextChars && cleanedText.length > maxTextChars) {
        recordTtsPreClientError('VOICE_INVALID_INPUT', cleanedText.length);
        throw new VoiceError('VOICE_INVALID_INPUT', `播报文本超过最大长度限制（${maxTextChars} 字符）。`, 400);
      }

      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      }

      const cacheable = cleanedText.length <= TTS_CACHE_MAX_CHARS;
      const cacheKey = cacheable
        ? `${ttsCfg.provider || ''}|${ttsCfg.model || ''}|${voice || ttsCfg.voice || ''}|${format || ttsCfg.format || ''}|${ttsCfg.speed ?? 1}|${cleanedText}`
        : null;
      if (cacheKey) {
        const hit = getCachedTts(cacheKey);
        if (hit) {
          return {
            audioBuffer: hit.audioBuffer,
            contentType: hit.contentType,
            ...(Number.isFinite(hit.playbackRate) && { playbackRate: hit.playbackRate }),
            cached: true
          };
        }
      }

      // voiceClient records metrics for calls that reach it; do not double-record here.
      const result = await voiceClient.synthesize({
        text: cleanedText,
        voice,
        format,
        signal
      });

      const resolvedPlaybackRate = Number.isFinite(result.playbackRate) ? result.playbackRate : 1;
      if (cacheKey && result?.audioBuffer?.length) {
        setCachedTts(cacheKey, {
          audioBuffer: result.audioBuffer,
          contentType: result.contentType,
          playbackRate: resolvedPlaybackRate
        });
      }

      return {
        audioBuffer: result.audioBuffer,
        contentType: result.contentType,
        ...(resolvedPlaybackRate !== 1 && { playbackRate: resolvedPlaybackRate })
      };
    } finally {
      activeTts = Math.max(0, activeTts - 1);
    }
  }

  return {
    isEnabled,
    getPublicConfig,
    transcribeAudio,
    synthesizeSpeech,
    asrMaxBytes,
    asrTimeoutMs,
    ttsTimeoutMs
  };
}

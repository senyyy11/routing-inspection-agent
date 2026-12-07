const CJK_STRONG_PUNCT = new Set(['。', '！', '？', '；', '\n']);
const ASCII_STRONG_PUNCT = new Set(['.', '!', '?', ';']);
const CLOSING_PUNCT = new Set(['”', '’', '」', '』', '）', ')']);
const CJK_WEAK_PUNCT = new Set(['，', '、', '：']);

function scanCodeFences(str) {
  let closedOut = '';
  let i = 0;
  let fenceChar = '';
  let fenceLen = 0;
  let unclosedStart = -1;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '`' || ch === '~') {
      let j = i;
      while (j < str.length && str[j] === ch) j++;
      const runLen = j - i;
      if (!fenceChar) {
        if (runLen >= 3) {
          fenceChar = ch;
          fenceLen = runLen;
          unclosedStart = i;
          closedOut += ' ';
          i = j;
          continue;
        }
      } else if (ch === fenceChar && runLen >= fenceLen) {
        fenceChar = '';
        fenceLen = 0;
        unclosedStart = -1;
        i = j;
        continue;
      }
      if (!fenceChar) closedOut += str.slice(i, j);
      i = j;
      continue;
    }
    if (!fenceChar) closedOut += ch;
    i++;
  }
  return {
    stripped: closedOut,
    hasUnclosed: Boolean(fenceChar),
    unclosedStart
  };
}

export function sanitizeForSpeech(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  let cleaned = scanCodeFences(text.replace(/\r\n?/g, '\n')).stripped
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/[^\s)）\]}>，。；！？、]+/g, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^[-*_]{3,}\s*$/gm, '')
    .replace(/^[\t ]*[-*+]\s+/gm, '')
    .replace(/^[\t ]*\d+\.\s+/gm, '')
    .replace(/\*{1,3}|_{1,3}|~~/g, '')
    .replace(/[ \t]+/g, ' ');

  cleaned = cleaned
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .join('\n')
    .replace(/([。！？；，、：.,!?;:])\1+/g, '$1')
    .trim();

  return cleaned;
}

export function buildCardSpeechPrompt(card, { now = Date.now() } = {}) {
  if (!card || typeof card !== 'object') return '';
  if (card.state && card.state !== 'proposed') return '';
  if (Number.isFinite(card.expiresAt) && card.expiresAt <= now) return '';

  if (card.kind === 'cancel') {
    return '请核对后说出“确认取消”或“取消本次下发”。';
  }
  if (card.kind === 'schedule') {
    return '已生成定时规则确认卡，请核对后说出“确认规则”或“取消本次下发”。';
  }
  if (card.device_state_at_confirm?.state === 'unavailable') {
    return '当前无法获取设备状态，请说出“重新检查”或“取消本次下发”。';
  }
  if (card.mayPreempt) {
    return '当前设备正在运行任务，请核对后说出“确认打断并下发”或“取消本次下发”。';
  }
  if (card.kind === 'submit') {
    return '已生成巡检确认卡，请核对后说出“确认下发”或“取消本次下发”。';
  }
  return '';
}

function advanceTrailingClosing(str, idx) {
  let end = idx;
  if (str[idx] === '\n') return end;
  while (end + 1 < str.length && CLOSING_PUNCT.has(str[end + 1])) {
    end++;
  }
  return end;
}

function isStrongPunctAt(str, idx, atFlush) {
  const ch = str[idx];
  if (CJK_STRONG_PUNCT.has(ch)) return true;
  if (!ASCII_STRONG_PUNCT.has(ch)) return false;

  let nextIdx = idx + 1;
  while (nextIdx < str.length && CLOSING_PUNCT.has(str[nextIdx])) {
    nextIdx++;
  }
  if (nextIdx >= str.length) return Boolean(atFlush);
  return /\s/.test(str[nextIdx]);
}

function findEarliestStrong(str, minChars, atFlush) {
  for (let i = 0; i < str.length; i++) {
    if (!isStrongPunctAt(str, i, atFlush)) continue;
    const end = advanceTrailingClosing(str, i);
    if (str.slice(0, end + 1).trim().length >= minChars) {
      return end;
    }
  }
  return -1;
}

function isWeakPunctAt(str, idx) {
  const ch = str[idx];
  if (CJK_WEAK_PUNCT.has(ch)) return true;
  if (ch !== ',' && ch !== ':') return false;
  const prev = idx > 0 ? str[idx - 1] : '';
  const next = idx + 1 < str.length ? str[idx + 1] : '';
  if (/\d/.test(prev) && /\d/.test(next)) return false;
  return true;
}

function findLastWeak(str, startIdx, endIdx) {
  const lo = Math.max(0, startIdx);
  const hi = Math.min(endIdx, str.length - 1);
  for (let i = hi; i >= lo; i--) {
    if (isWeakPunctAt(str, i)) return i;
  }
  return -1;
}

function safeHardCut(str, maxLen) {
  let cut = Math.min(maxLen, str.length);
  if (cut > 0 && cut < str.length) {
    const code = str.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      cut = cut > 1 ? cut - 1 : Math.min(2, str.length);
    }
  }
  return cut;
}

export function splitSpeechSentences(
  buffer,
  { flush = false, minChars = 8, softMaxChars = 80, hardMaxChars = 120 } = {}
) {
  if (typeof buffer !== 'string' || !buffer) {
    return { sentences: [], remainder: '' };
  }

  let remaining = buffer;
  const sentences = [];

  while (remaining.length > 0) {
    remaining = remaining.replace(/^\s+/, '');
    if (!remaining) break;

    const strongIdx = findEarliestStrong(remaining, minChars, flush);
    if (strongIdx !== -1 && strongIdx < softMaxChars) {
      const piece = remaining.slice(0, strongIdx + 1).trim();
      if (piece) sentences.push(piece);
      remaining = remaining.slice(strongIdx + 1);
      continue;
    }

    if (remaining.length > softMaxChars) {
      const weakIdx = findLastWeak(remaining, minChars - 1, softMaxChars - 1);
      if (weakIdx !== -1) {
        const piece = remaining.slice(0, weakIdx + 1).trim();
        if (piece) sentences.push(piece);
        remaining = remaining.slice(weakIdx + 1);
        continue;
      }

      if (strongIdx !== -1 && strongIdx < hardMaxChars) {
        const piece = remaining.slice(0, strongIdx + 1).trim();
        if (piece) sentences.push(piece);
        remaining = remaining.slice(strongIdx + 1);
        continue;
      }

      if (remaining.length >= hardMaxChars) {
        const weakHardIdx = findLastWeak(remaining, softMaxChars, hardMaxChars - 1);
        const cut = weakHardIdx !== -1 ? weakHardIdx + 1 : safeHardCut(remaining, hardMaxChars);
        const piece = remaining.slice(0, cut).trim();
        if (piece) sentences.push(piece);
        remaining = remaining.slice(cut);
        continue;
      }
    }

    break;
  }

  if (flush) {
    const tail = remaining.trim();
    if (tail) sentences.push(tail);
    return { sentences, remainder: '' };
  }

  return { sentences, remainder: remaining };
}

async function defaultFetchAudio(text, signal) {
  const response = await fetch('/api/voice/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
    signal
  });
  if (!response.ok) {
    throw new Error('语音合成失败。');
  }
  return response.blob();
}

export function createVoicePlayer({
  fetchAudio = defaultFetchAudio,
  createAudio,
  createObjectURL,
  revokeObjectURL,
  onStateChange
} = {}) {
  let enabled = true;
  let generation = 0;
  let activePumpGen = 0;
  let queue = [];
  let speaking = false;
  let speakingMessageId = null;
  let currentAudio = null;
  let currentObjectUrlEntry = null;
  let currentFinishResolve = null;
  let activeTurn = null;
  let sharedAudioCtx = null;
  const inFlightControllers = new Set();

  const createUrl = blob => (typeof createObjectURL === 'function' ? createObjectURL(blob) : URL.createObjectURL(blob));
  const revokeUrl = url => (typeof revokeObjectURL === 'function' ? revokeObjectURL(url) : URL.revokeObjectURL(url));
  const makeAudio = url => (typeof createAudio === 'function' ? createAudio(url) : (typeof Audio !== 'undefined' ? new Audio(url) : null));

  function emitState() {
    onStateChange?.({ enabled, speaking, speakingMessageId });
  }

  function unlock() {
    try {
      if (!sharedAudioCtx) {
        const Ctx = typeof window !== 'undefined'
          ? (window.AudioContext || window.webkitAudioContext)
          : globalThis.AudioContext;
        if (Ctx) sharedAudioCtx = new Ctx();
      }
      if (sharedAudioCtx?.state === 'suspended' && typeof sharedAudioCtx.resume === 'function') {
        sharedAudioCtx.resume().catch(() => {});
      }
    } catch {
      // ignore autoplay unlock failures outside browser gesture
    }
  }

  function startPrefetch(item, gen) {
    if (!item) return Promise.resolve(null);
    if (item.promise) return item.promise;
    const controller = new AbortController();
    item.controller = controller;
    inFlightControllers.add(controller);
    item.promise = (async () => {
      try {
        const blob = await fetchAudio(item.text, controller.signal);
        if (gen !== generation || item.aborted || controller.signal.aborted) {
          return null;
        }
        return blob ?? null;
      } catch {
        return null;
      } finally {
        inFlightControllers.delete(controller);
      }
    })();
    return item.promise;
  }

  async function playBlob(blob, gen) {
    if (gen !== generation) return;
    let urlEntry = null;
    try {
      const objectUrl = createUrl(blob);
      urlEntry = objectUrl ? { url: objectUrl, revoked: false } : null;
      if (gen !== generation) return;
      currentObjectUrlEntry = urlEntry;
      const audio = makeAudio(objectUrl);
      if (!audio || gen !== generation) return;
      currentAudio = audio;

      await new Promise(resolve => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (currentFinishResolve === finish) currentFinishResolve = null;
          try { audio.removeEventListener?.('ended', finish); } catch {}
          try { audio.removeEventListener?.('error', finish); } catch {}
          try { audio.onended = null; audio.onerror = null; } catch {}
          resolve();
        };
        currentFinishResolve = finish;
        if (typeof audio.addEventListener === 'function') {
          audio.addEventListener('ended', finish, { once: true });
          audio.addEventListener('error', finish, { once: true });
        }
        audio.onended = finish;
        audio.onerror = finish;

        if (gen !== generation) {
          finish();
          return;
        }
        try {
          const playResult = audio.play?.();
          if (playResult && typeof playResult.catch === 'function') {
            playResult.catch(() => finish());
          }
        } catch {
          finish();
        }
      });
    } catch {
      // ignore individual audio errors so subsequent sentences can proceed
    } finally {
      if (currentAudio) {
        try { currentAudio.pause?.(); } catch {}
        try { currentAudio.onended = null; currentAudio.onerror = null; currentAudio.src = ''; } catch {}
        currentAudio = null;
      }
      if (urlEntry) {
        if (!urlEntry.revoked) {
          urlEntry.revoked = true;
          try { revokeUrl(urlEntry.url); } catch {}
        }
        if (currentObjectUrlEntry === urlEntry) currentObjectUrlEntry = null;
      }
    }
  }

  async function pump(gen) {
    if (activePumpGen === gen) return;
    activePumpGen = gen;
    try {
      while (gen === generation && queue.length > 0) {
        const current = queue.shift();
        const next = queue[0] ?? null;

        if (!speaking || speakingMessageId !== current.messageId) {
          speaking = true;
          speakingMessageId = current.messageId ?? null;
          emitState();
        }

        const currentPromise = startPrefetch(current, gen);
        if (next) void startPrefetch(next, gen);

        const blob = await currentPromise;
        if (gen !== generation || current.aborted) break;
        if (!blob) continue;

        await playBlob(blob, gen);
      }
    } finally {
      if (activePumpGen === gen) activePumpGen = 0;
      if (gen === generation && (speaking || speakingMessageId !== null)) {
        speaking = false;
        speakingMessageId = null;
        emitState();
      }
    }
  }

  function enqueueSentences(sentences, messageId) {
    let added = false;
    for (const raw of sentences) {
      const clean = sanitizeForSpeech(raw);
      if (!clean) continue;
      queue.push({
        text: clean,
        messageId: messageId ?? null,
        aborted: false,
        controller: null,
        promise: null
      });
      added = true;
    }
    if (added) {
      void pump(generation);
    }
  }

  function stop() {
    generation++;
    if (activeTurn) activeTurn.suppressed = true;

    for (const item of queue) {
      item.aborted = true;
      try { item.controller?.abort(); } catch {}
    }
    queue = [];

    for (const controller of inFlightControllers) {
      try { controller.abort(); } catch {}
    }
    inFlightControllers.clear();

    if (currentAudio) {
      try { currentAudio.pause?.(); } catch {}
      try { currentAudio.onended = null; currentAudio.onerror = null; currentAudio.src = ''; } catch {}
      currentAudio = null;
    }
    if (currentObjectUrlEntry) {
      const entry = currentObjectUrlEntry;
      currentObjectUrlEntry = null;
      if (!entry.revoked) {
        entry.revoked = true;
        try { revokeUrl(entry.url); } catch {}
      }
    }
    if (currentFinishResolve) {
      const resolve = currentFinishResolve;
      currentFinishResolve = null;
      resolve();
    }
    if (speaking || speakingMessageId !== null) {
      speaking = false;
      speakingMessageId = null;
      emitState();
    }
  }

  function setEnabled(bool) {
    const next = Boolean(bool);
    if (enabled === next) return;
    enabled = next;
    if (!enabled) {
      stop();
    }
    emitState();
  }

  function beginTurn(messageKey = null) {
    stop();
    activeTurn = {
      messageKey,
      rawBuffer: '',
      hasAnswerDelta: false,
      streamedAnyText: false,
      suppressed: false
    };
  }

  function onStreamEvent(type, data) {
    if (!enabled || !activeTurn || activeTurn.suppressed) return;
    if (type === 'answer_delta') {
      activeTurn.hasAnswerDelta = true;
    } else if (type === 'delta') {
      if (activeTurn.hasAnswerDelta) return;
    } else {
      return;
    }

    const chunk = typeof data === 'string' ? data : (typeof data?.text === 'string' ? data.text : '');
    if (!chunk) return;

    activeTurn.streamedAnyText = true;
    activeTurn.rawBuffer += chunk;

    const fenceScan = scanCodeFences(activeTurn.rawBuffer);
    if (fenceScan.hasUnclosed) {
      if (activeTurn.rawBuffer.length - fenceScan.unclosedStart < 1200) {
        return;
      }
      const prefix = scanCodeFences(activeTurn.rawBuffer.slice(0, fenceScan.unclosedStart)).stripped;
      activeTurn.rawBuffer = activeTurn.rawBuffer.slice(fenceScan.unclosedStart);
      if (prefix) {
        const { sentences, remainder } = splitSpeechSentences(prefix, { flush: false });
        if (sentences.length > 0) enqueueSentences(sentences, activeTurn.messageKey);
        if (remainder) activeTurn.rawBuffer = remainder + activeTurn.rawBuffer;
      }
      return;
    }

    activeTurn.rawBuffer = fenceScan.stripped;
    const { sentences, remainder } = splitSpeechSentences(activeTurn.rawBuffer, { flush: false });
    activeTurn.rawBuffer = remainder;
    enqueueSentences(sentences, activeTurn.messageKey);
  }

  function onTurnDone(reply, messageKey = null, turnKey = messageKey) {
    const matchesActiveTurn = Boolean(
      activeTurn && (!turnKey || !activeTurn.messageKey || activeTurn.messageKey === turnKey)
    );
    if (!enabled) {
      activeTurn = null;
      return;
    }
    if (reply?.requestCancelled) {
      activeTurn = null;
      return;
    }
    if (matchesActiveTurn && activeTurn.suppressed) {
      activeTurn = null;
      return;
    }

    const currentTurn = matchesActiveTurn ? activeTurn : null;
    const msgId = messageKey ?? currentTurn?.messageKey ?? null;
    if (currentTurn?.streamedAnyText) {
      const drained = scanCodeFences(currentTurn.rawBuffer).stripped;
      const { sentences } = splitSpeechSentences(drained, { flush: true });
      enqueueSentences(sentences, msgId);
    } else {
      const sanitizedFull = sanitizeForSpeech(reply?.text ?? '');
      if (sanitizedFull) {
        const { sentences } = splitSpeechSentences(sanitizedFull, { flush: true });
        enqueueSentences(sentences, msgId);
      }
    }

    const cardPrompt = buildCardSpeechPrompt(reply?.card);
    if (cardPrompt) {
      enqueueSentences([cardPrompt], msgId);
    }
    activeTurn = null;
  }

  function replayMessage(message) {
    stop();
    if (!message || typeof message !== 'object') return;
    const msgId = message.id ?? message.clientKey ?? null;
    const sanitized = sanitizeForSpeech(message.text ?? '');
    const sentences = sanitized ? splitSpeechSentences(sanitized, { flush: true }).sentences : [];
    const cardPrompt = buildCardSpeechPrompt(message.card);
    if (cardPrompt) sentences.push(cardPrompt);
    enqueueSentences(sentences, msgId);
  }

  return {
    unlock,
    setEnabled,
    isEnabled: () => enabled,
    isSpeaking: () => speaking,
    getSpeakingMessageId: () => speakingMessageId,
    beginTurn,
    onStreamEvent,
    onTurnDone,
    replayMessage,
    stop
  };
}

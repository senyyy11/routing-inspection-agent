import { useEffect, useRef, useState, useSyncExternalStore, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { Virtuoso } from 'react-virtuoso';
import { sessionStore } from './session-store.js';
import { parseEvents } from './stream.js';
import { TaskPanel } from './task-panel.jsx';
import { SchedulePanel } from './schedule-panel.jsx';
import { useTaskFeed } from './task-feed.js';
import { terminalTask } from '../agent/task-state.js';
import { timelineWithCurrentCards } from './proposal-card.jsx';
import { Message } from './message.jsx';
import { DeleteChatDialog } from './delete-chat-dialog.jsx';
import { applyAssistantStreamEvent, finalizeAssistantReply } from './thinking-panel.jsx';
import { createVoiceRecorder } from './voice-recorder.js';
import { createVoicePlayer } from './voice-player.js';

export const DEFAULT_VOICE_CONFIG = {
  enabled: false,
  asrEnabled: false,
  ttsEnabled: false,
  maxDurationSec: 60,
  maxTextChars: 400
};

export function readAutoTtsPreference() {
  try {
    if (typeof localStorage === 'undefined') return true;
    const value = localStorage.getItem('inspection-voice-tts');
    if (value === '0' || value === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

export function writeAutoTtsPreference(enabled) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('inspection-voice-tts', enabled ? '1' : '0');
    }
  } catch {
    // ignore storage errors
  }
}

export function createClientId(cryptoObj = globalThis.crypto) {
  if (typeof cryptoObj?.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof cryptoObj?.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function formatRecordingDuration(elapsedSec) {
  const sec = Math.max(0, Math.floor(Number.isFinite(elapsedSec) ? elapsedSec : 0));
  const mins = String(Math.floor(sec / 60)).padStart(2, '0');
  const rem = String(sec % 60).padStart(2, '0');
  return `${mins}:${rem}`;
}

export function appendRecognizedDraft(existingDraft, recognizedText) {
  const next = typeof recognizedText === 'string' ? recognizedText.trim() : '';
  if (!next) return typeof existingDraft === 'string' ? existingDraft : '';
  const current = typeof existingDraft === 'string' ? existingDraft : '';
  if (!current.trim()) return next;
  return /\s$/.test(current) ? `${current}${next}` : `${current} ${next}`;
}

export const icons = {
  plus: 'M12 5v14M5 12h14',
  arrow: 'M12 19V5m-6 6 6-6 6 6',
  menu: 'M4 6h16M4 12h16M4 18h16',
  clock: 'M12 8v5l3 2M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z',
  activity: 'M3 12h4l3-7 4 14 3-7h4',
  map: 'm3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3V6Zm6-3v15m6-12v15',
  image: 'M3 5h18v14H3V5Zm0 11 5-5 4 4 2-2 7 6m-6-10h.01',
  chat: 'M20 11.5a7.5 7.5 0 0 1-7.5 7.5h-8L6 15.5a7.5 7.5 0 1 1 14-4Z',
  trash: 'M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5',
  panel: 'M4 4h16v16H4zM10 4v16',
  mic: 'M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3ZM19 10v2a7 7 0 0 1-14 0v-2M12 19v3M8 22h8',
  volume: 'M11 5 6 9H2v6h4l5 4V5Zm4.5 3.5a5 5 0 0 1 0 7m2.8-9.8a9 9 0 0 1 0 12.6',
  volumeOff: 'M11 5 6 9H2v6h4l5 4V5Zm11 4-6 6m0-6 6 6',
  stop: 'M6 6h12v12H6z'
};
export function Icon({ name, size = 18 }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>;
}

export function VoiceControls({
  voiceConfig = DEFAULT_VOICE_CONFIG,
  voiceState = 'idle',
  recordingTick = { elapsedSec: 0, remainingSec: 60, warning: false },
  autoTts = true,
  speaking = false,
  disabled = false,
  sending = false,
  loading = false,
  archived = false,
  onToggleAutoTts,
  onStopSpeaking,
  onMicClick
}) {
  const asrEnabled = Boolean(voiceConfig?.asrEnabled);
  const ttsEnabled = Boolean(voiceConfig?.ttsEnabled);
  if (!asrEnabled && !ttsEnabled) return null;

  const micDisabled = disabled || sending || loading || archived || voiceState === 'transcribing';
  const recording = voiceState === 'recording';
  const transcribing = voiceState === 'transcribing';

  return <>
    {ttsEnabled && <button
      type="button"
      className={'quiet voice-toggle' + (autoTts ? ' voice-toggle--on' : '')}
      aria-pressed={Boolean(autoTts)}
      onClick={onToggleAutoTts}
    >
      <Icon name={autoTts ? 'volume' : 'volumeOff'} size={15} />
      <span>{autoTts ? '自动播报 开' : '自动播报 关'}</span>
    </button>}
    {ttsEnabled && speaking && <button
      type="button"
      className="quiet voice-stop"
      onClick={onStopSpeaking}
    >
      <Icon name="stop" size={14} />
      <span>停止播报</span>
    </button>}
    {asrEnabled && <button
      type="button"
      className={'quiet voice-btn' + (recording ? ' voice-btn--recording' : '') + (transcribing ? ' voice-btn--busy' : '')}
      disabled={micDisabled}
      aria-pressed={recording}
      aria-label={recording ? '停止录音并发送' : transcribing ? '正在识别语音' : '开始语音输入'}
      onClick={onMicClick}
    >
      {recording ? <>
        <span className="voice-dot" aria-hidden="true" />
        <span>{formatRecordingDuration(recordingTick?.elapsedSec ?? 0)}</span>
        <span>{recordingTick?.warning ? `剩 ${recordingTick.remainingSec}s · 点击发送` : '点击发送'}</span>
      </> : transcribing ? <span>识别中…</span> : <>
        <Icon name="mic" size={15} />
        <span>语音</span>
      </>}
    </button>}
  </>;
}

async function json(url, body) {
  const response = await fetch(url, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? '请求失败。');
  return data;
}

const suggestions = [
  ['map', '巡检默认路线', { type: 'default_route' }],
  ['activity', '查看设备状态', { type: 'device_status' }],
  ['clock', '选择巡检区域', null],
  ['image', '查看任务结果', null]
];

export function Thread({
  selection,
  device,
  catalog,
  modelName,
  disabled,
  onUpdate,
  onCreated,
  onTaskChange,
  debug,
  voiceConfig = DEFAULT_VOICE_CONFIG,
  autoTts = true,
  onToggleAutoTts
}) {
  const recordKey = selection.key ?? selection.id;
  const state = useSyncExternalStore(
    sessionStore.subscribe,
    () => sessionStore.get(recordKey),
    () => sessionStore.get(recordKey)
  );
  const { session, history, draft, area, areaOpen, loading, paging, error, atBottom, request, lifecycle } = state;
  const sending = ['pending', 'queued'].includes(request.state);
  const set = (field, value) => sessionStore.update(recordKey, previous => ({
    [field]: typeof value === 'function' ? value(previous[field]) : value
  }));
  const setHistory = value => set('history', value);
  const setArea = value => set('area', value);
  const setAreaOpen = value => set('areaOpen', value);
  const setError = value => set('error', value);
  const bottom = useRef(atBottom);
  const list = useRef(null);
  const composer = useRef(null);
  const scrollElement = useRef(null);
  const scrollListener = useRef(null);
  const scrollerRef = useCallback(element => {
    if (scrollElement.current && scrollListener.current) scrollElement.current.removeEventListener('scroll', scrollListener.current);
    scrollElement.current = element;
    if (element) {
      scrollListener.current = () => {
        sessionStore.update(recordKey, { scrollTop: element.scrollTop });
        list.current?.getState(scroll => sessionStore.update(recordKey, { scroll }));
      };
      element.addEventListener('scroll', scrollListener.current, { passive: true });
    }
  }, [recordKey]);
  const pageBusy = useRef(false);
  const mounted = useRef(true);
  const [voiceState, setVoiceState] = useState('idle');
  const [recordingTick, setRecordingTick] = useState({
    elapsedSec: 0,
    remainingSec: voiceConfig?.maxDurationSec ?? 60,
    warning: false
  });
  const [voiceNotice, setVoiceNotice] = useState('');
  const [ttsState, setTtsState] = useState({ speaking: false, speakingMessageId: null });
  const voiceStateRef = useRef('idle');
  const voiceAttemptRef = useRef(0);
  const micStoppingRef = useRef(false);
  const voiceRecorderRef = useRef(null);
  const asrAbortRef = useRef(null);
  const autoTtsRef = useRef(autoTts);
  const voiceConfigRef = useRef(voiceConfig);
  autoTtsRef.current = autoTts;
  voiceConfigRef.current = voiceConfig;

  const voicePlayerRef = useRef(null);
  if (!voicePlayerRef.current) {
    voicePlayerRef.current = createVoicePlayer({
      onStateChange: next => {
        if (mounted.current) {
          setTtsState({ speaking: next.speaking, speakingMessageId: next.speakingMessageId });
        }
      }
    });
  }

  const chatId = session?.id ?? selection.id;
  const taskFeed = useTaskFeed(chatId);
  const historyCount = history.items.length;
  const path = id => '/api/chats/' + id;

  function restore(data, includeRequest = true) {
    const previous = sessionStore.get(recordKey);
    const currentMessages = previous.history.items.filter(message => message.id);
    const merged = new Map([...currentMessages, ...data.messages].map(message => [message.id, message]));
    const items = [...merged.values()].sort((a, b) => Number(a.id) - Number(b.id));
    const keepsOlder = currentMessages.length && data.messages.length && BigInt(currentMessages[0].id) < BigInt(data.messages[0].id);
    const currentSession = previous.session;
    const olderVersion = currentSession && (data.session.draftVersion ?? 0) < (currentSession.draftVersion ?? 0);
    const patch = { session: olderVersion ? currentSession : data.session,
      history: { items, first: 1000000000 - Math.max(0, items.length - data.messages.length), before: keepsOlder ? previous.history.before : data.before } };
    if (includeRequest && data.session.request) {
      const stalePending = data.session.request.client_request_id === previous.request.client_request_id
        && ['pending', 'queued'].includes(data.session.request.state) && ['completed', 'failed', 'cancelled'].includes(previous.request.state);
      if (!stalePending) patch.request = data.session.request;
      const body = data.session.request.body;
      if (body?.text || body?.action) patch.lastSubmission = { text: body.text ?? data.messages.findLast(message => message.role === 'user')?.text ?? '重试请求', action: body.action };
      if (data.session.request.state === 'failed') patch.lifecycle = 'failed';
      if (data.session.request.state === 'cancelled') patch.lifecycle = 'cancelled';
    }
    sessionStore.update(recordKey, patch);
    if (mounted.current) taskFeed.applySnapshot(data.session.taskVersion, data.session.tasks);
  }

  useEffect(() => {
    mounted.current = true;
    sessionStore.select(recordKey);
    if (!chatId) return () => {
      mounted.current = false;
      voiceAttemptRef.current++;
      micStoppingRef.current = false;
      voiceStateRef.current = 'idle';
      void voiceRecorderRef.current?.cancel();
      asrAbortRef.current?.abort();
      asrAbortRef.current = null;
      voicePlayerRef.current?.stop();
    };
    let current = true;
    set('loading', !session);
    json(path(chatId) + '?resetQueryFocus=1').then(data => {
      if (current && !sessionStore.get(recordKey).localRequest) restore(data);
    }).catch(err => { if (current) setError(err.message); })
      .finally(() => { if (current) set('loading', false); });
    return () => {
      current = false;
      mounted.current = false;
      voiceAttemptRef.current++;
      micStoppingRef.current = false;
      voiceStateRef.current = 'idle';
      void voiceRecorderRef.current?.cancel();
      asrAbortRef.current?.abort();
      asrAbortRef.current = null;
      voicePlayerRef.current?.stop();
      list.current?.getState(scroll => sessionStore.update(recordKey, { scroll }));
    };
  }, [recordKey]);

  useEffect(() => {
    voicePlayerRef.current?.setEnabled(Boolean(voiceConfig?.ttsEnabled && autoTts));
  }, [voiceConfig?.ttsEnabled, autoTts]);

  const cancelVoice = useCallback(() => {
    voiceAttemptRef.current++;
    micStoppingRef.current = false;
    if (voiceStateRef.current === 'recording') {
      void voiceRecorderRef.current?.cancel();
      voiceStateRef.current = 'idle';
      setVoiceState('idle');
      setVoiceNotice('');
    } else if (voiceStateRef.current === 'transcribing') {
      asrAbortRef.current?.abort();
      asrAbortRef.current = null;
      voiceStateRef.current = 'idle';
      setVoiceState('idle');
    }
  }, []);

  useEffect(() => {
    if (voiceState === 'idle') return;
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        cancelVoice();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [voiceState, cancelVoice]);

  useEffect(() => {
    if (!chatId || !sending || state.localRequest) return;
    let current = true;
    async function recover() {
      try {
        const data = await json(path(chatId));
        if (!current) return;
        restore(data);
        const status = data.session.request ?? { state: 'completed' };
        if (!['pending', 'queued'].includes(status.state)) sessionStore.complete(recordKey, status);
      } catch (err) { if (current) setError(err.message); }
    }
    void recover();
    const timer = setInterval(recover, 1000);
    return () => { current = false; clearInterval(timer); };
  }, [chatId, sending, state.localRequest]);

  useEffect(() => {
    if (taskFeed.version !== null && chatId) onTaskChange(chatId, taskFeed.tasks);
  }, [chatId, taskFeed.version]);

  async function loadOlder() {
    if (!session || !history.before || pageBusy.current) return;
    pageBusy.current = true;
    set('paging', true);
    try {
      const data = await json(path(session.id) + '?before=' + history.before);
      setHistory(previous => ({ items: [...data.messages, ...previous.items],
        first: previous.first - data.messages.length, before: data.before }));
    } catch (err) { setError(err.message); }
    finally { set('paging', false); pageBusy.current = false; }
  }

  async function send(value, action) {
    const text = value.trim();
    const current = sessionStore.get(recordKey);
    const confirming = action?.type === 'confirm';
    if (!text || disabled || current.loading || current.session?.archivedAt) return;
    if (['pending', 'queued'].includes(current.request.state) && !confirming) {
      setError('上一条还在处理中');
      return;
    }
    setVoiceNotice('');
    const clientRequestId = createClientId();
    const previousRequest = current.request;
    if (!confirming) sessionStore.update(recordKey, { request: { state: 'pending', client_request_id: clientRequestId },
      lifecycle: 'pending', localRequest: true, error: '', lastSubmission: { text, action } });
    let active = current.session;
    const key = clientRequestId;
    const shouldSpeak = Boolean(voiceConfigRef.current?.ttsEnabled && autoTtsRef.current
      && mounted.current && sessionStore.isSelected(recordKey));
    if (shouldSpeak) {
      voicePlayerRef.current?.unlock();
      voicePlayerRef.current?.beginTurn(key);
    } else {
      voicePlayerRef.current?.stop();
    }
    const patchReply = fn => setHistory(previous => ({ ...previous,
      items: previous.items.map(item => item.clientKey === key ? fn(item) : item) }));
    const scrollToReply = () => {
      if (mounted.current && sessionStore.isSelected(recordKey) && bottom.current) requestAnimationFrame(() => list.current?.autoscrollToBottom());
    };
    try {
      if (!active) {
        active = await json('/api/chats', { deviceId: device.id });
        sessionStore.update(recordKey, { session: active });
        sessionStore.bind(recordKey, active.id);
        onCreated(recordKey, active.id, device.id);
      }
      setHistory(previous => ({ ...previous, items: [
        ...previous.items,
        { clientKey: key + '-user', role: 'user', text },
        { clientKey: key, role: 'assistant', text: '', streaming: true }
      ] }));
      set('draft', '');
      const response = await fetch(path(active.id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ ...(action ? { action } : { text }), client_request_id: clientRequestId,
          ui_scope_area: current.area || null })
      });
      if (!response.ok) throw new Error((await response.json()).error ?? '请求失败。');
      let completed = false;
      let finalRequest;
      const streamState = { hasAnswerDelta: false };
      for await (const { type, data } of parseEvents(response.body)) {
        if (type === 'stage') {
          patchReply(item => applyAssistantStreamEvent(item, type, data, streamState).item);
          if (!confirming) set('request', { state: /排队/u.test(data.text) ? 'queued' : 'pending', client_request_id: clientRequestId });
        } else if (type === 'model_reply' || type === 'thinking_step' || type === 'thinking_delta' || type === 'answer_delta' || type === 'delta') {
          let shouldScroll = false;
          patchReply(item => {
            const next = applyAssistantStreamEvent(item, type, data, streamState);
            if (next.hasAnswerDelta) streamState.hasAnswerDelta = true;
            if (next.scroll) shouldScroll = true;
            return next.item;
          });
          if (type === 'answer_delta') streamState.hasAnswerDelta = true;
          if ((type === 'answer_delta' || type === 'delta') && mounted.current && sessionStore.isSelected(recordKey)) {
            voicePlayerRef.current?.onStreamEvent(type, data);
          }
          if (shouldScroll) scrollToReply();
        }
        if (type === 'error') throw new Error(data.text);
        if (type === 'done') {
          completed = true;
          finalRequest = data.session.request ?? { state: data.reply.requestFailed ? 'failed' : 'completed', client_request_id: clientRequestId };
          sessionStore.update(recordKey, { session: data.session });
          if (mounted.current) taskFeed.applySnapshot(data.session.taskVersion, data.session.tasks);
          setHistory(previous => ({ ...previous, items: previous.items.map(item => {
            if (item.clientKey === key) return finalizeAssistantReply(item, data, key);
            if (item.clientKey === key + '-user') return { ...item, id: data.userMessageId };
            return item;
          }) }));
          if (mounted.current && sessionStore.isSelected(recordKey)) {
            voicePlayerRef.current?.onTurnDone(data.reply, data.assistantMessageId ?? key, key);
          }
          scrollToReply();
        }
      }
      if (!completed) throw new Error('连接已中断，正在核对会话记录。');
      if (!confirming) sessionStore.complete(recordKey, finalRequest);
    } catch (err) {
      if (mounted.current && sessionStore.isSelected(recordKey)) voicePlayerRef.current?.stop();
      setError(err.message);
      let status = { state: 'failed', client_request_id: clientRequestId };
      if (active) {
        try {
          const snapshot = await json(path(active.id));
          restore(snapshot, !confirming);
          if (snapshot.session.request?.client_request_id === clientRequestId) status = snapshot.session.request;
        } catch { patchReply(item => ({ ...item, streaming: false, text: item.text || '回复暂不可用。' })); }
      }
      if (!confirming) {
        if (['pending', 'queued'].includes(status.state)) sessionStore.update(recordKey, { request: status, localRequest: false });
        else sessionStore.complete(recordKey, status);
      }
    } finally {
      if (confirming) set('request', sessionStore.get(recordKey).localRequest ? previousRequest : sessionStore.get(recordKey).request);
      if (active) onUpdate(active.id);
    }
  }

  async function cancelRequest() {
    voicePlayerRef.current?.stop();
    if (!chatId) return;
    try {
      await json(path(chatId) + '/request/cancel', { client_request_id: request.client_request_id });
      const snapshot = await json(path(chatId));
      restore(snapshot);
      if (!['pending', 'queued'].includes(snapshot.session.request?.state)) {
        sessionStore.complete(recordKey, snapshot.session.request ?? { state: 'cancelled' });
      }
    } catch (err) { setError(err.message); }
  }

  async function processRecordedAudio(result, attemptId) {
    if (attemptId !== voiceAttemptRef.current) return;
    if (!result) {
      if (mounted.current && attemptId === voiceAttemptRef.current) {
        voiceStateRef.current = 'idle';
        setVoiceState('idle');
      }
      return;
    }
    if (result.silent) {
      if (mounted.current && attemptId === voiceAttemptRef.current) {
        voiceStateRef.current = 'idle';
        setVoiceState('idle');
        setVoiceNotice('未检测到有效语音，请靠近麦克风重试');
      }
      return;
    }
    if (!mounted.current || !sessionStore.isSelected(recordKey) || attemptId !== voiceAttemptRef.current) return;
    voiceStateRef.current = 'transcribing';
    setVoiceState('transcribing');
    const controller = new AbortController();
    asrAbortRef.current = controller;
    try {
      const response = await fetch('/api/voice/asr', {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: result.wavBytes,
        signal: controller.signal
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload.error || '语音识别失败，请重试。');
      }
      if (!mounted.current || !sessionStore.isSelected(recordKey) || controller.signal.aborted || attemptId !== voiceAttemptRef.current) return;
      const recognized = typeof payload.text === 'string' ? payload.text.trim() : '';
      if (!recognized) {
        setVoiceNotice('未检测到有效语音，请靠近麦克风重试');
        return;
      }
      if (result.reason === 'max_duration') {
        const latestDraft = sessionStore.get(recordKey).draft;
        set('draft', appendRecognizedDraft(latestDraft, recognized));
        setVoiceNotice('单次录音已达 60 秒上限，识别内容已填入输入框，可继续补充或核对后发送。');
        requestAnimationFrame(() => composer.current?.focus());
      } else {
        voiceStateRef.current = 'idle';
        setVoiceState('idle');
        await send(recognized);
        return;
      }
    } catch (err) {
      if (err?.name === 'AbortError' || attemptId !== voiceAttemptRef.current) return;
      if (mounted.current) setVoiceNotice(err?.message || '语音识别失败，请重试。');
    } finally {
      if (asrAbortRef.current === controller) asrAbortRef.current = null;
      if (mounted.current && attemptId === voiceAttemptRef.current) {
        voiceStateRef.current = 'idle';
        setVoiceState('idle');
      }
    }
  }

  async function handleMicClick() {
    voicePlayerRef.current?.unlock();
    voicePlayerRef.current?.stop();
    setVoiceNotice('');

    if (voiceStateRef.current === 'recording') {
      if (micStoppingRef.current) return;
      const recorder = voiceRecorderRef.current;
      if (!recorder) return;
      const attemptId = voiceAttemptRef.current;
      if (!recorder.isRecording()) {
        cancelVoice();
        return;
      }
      micStoppingRef.current = true;
      try {
        const result = await recorder.stop();
        if (attemptId !== voiceAttemptRef.current) return;
        await processRecordedAudio(result, attemptId);
      } catch (err) {
        if (mounted.current && attemptId === voiceAttemptRef.current) {
          voiceStateRef.current = 'idle';
          setVoiceState('idle');
          setVoiceNotice(err?.message || '停止录音失败。');
        }
      } finally {
        if (attemptId === voiceAttemptRef.current) {
          micStoppingRef.current = false;
        }
      }
      return;
    }

    if (voiceStateRef.current !== 'idle' || disabled || sending || loading || archived) return;

    const attemptId = ++voiceAttemptRef.current;
    micStoppingRef.current = false;
    const maxSec = voiceConfigRef.current?.maxDurationSec || 60;
    const recorder = createVoiceRecorder({
      maxDurationSec: maxSec,
      warnRemainingSec: 10,
      onTick: tick => {
        if (mounted.current && attemptId === voiceAttemptRef.current) setRecordingTick(tick);
      },
      onAutoStop: autoResult => {
        if (attemptId === voiceAttemptRef.current) {
          void processRecordedAudio(autoResult, attemptId);
        }
      }
    });
    voiceRecorderRef.current = recorder;
    setRecordingTick({ elapsedSec: 0, remainingSec: maxSec, warning: false });
    voiceStateRef.current = 'recording';
    setVoiceState('recording');
    try {
      await recorder.start();
      if (attemptId !== voiceAttemptRef.current) {
        void recorder.cancel();
        return;
      }
      if ((!mounted.current || !recorder.isRecording()) && mounted.current && voiceStateRef.current === 'recording') {
        voiceStateRef.current = 'idle';
        setVoiceState('idle');
      }
    } catch (err) {
      if (mounted.current && attemptId === voiceAttemptRef.current) {
        voiceStateRef.current = 'idle';
        setVoiceState('idle');
        setVoiceNotice(err?.message || '无法启动录音，请检查麦克风权限。');
      }
    }
  }

  function handleToggleAutoTts() {
    voicePlayerRef.current?.unlock();
    if (autoTtsRef.current) voicePlayerRef.current?.stop();
    onToggleAutoTts?.();
  }

  const areas = [...new Set(catalog.points.flatMap(point =>
    Array.isArray(point.regions) && point.regions.length ? point.regions : [point.region ?? point.area].filter(Boolean)
  ))];
  const phase = taskFeed.tasks.some(task => task.status === 'dispatch_unknown')
    || (!taskFeed.tasks.length && session?.phase === 'dispatch_unknown') ? 'dispatch_unknown' : 'draft';
  const canChooseArea = phase === 'draft';
  const archived = Boolean(session?.archivedAt);
  const taskById = new Map(taskFeed.tasks.map(task => [task.id, task]));
  const taskByDeviceId = new Map(taskFeed.tasks.filter(task => task.taskId).map(task => [`${task.deviceId}/${task.taskId}`, task]));
  const unfinished = taskFeed.tasks.filter(task => !terminalTask(task.status)).length;
  const pending = !archived && session?.pending?.state === 'proposed' ? session.pending : null;
  const taskDraft = session?.taskDraft;
  const targetDeviceId = taskDraft ? taskDraft.slots.target_device.value?.id ?? null : device.id;
  const targetDeviceName = catalog.devices.find(item => item.id === targetDeviceId)?.name ?? '待选择';
  const defaultRouteAction = { type: 'default_route', draft_id: taskDraft?.draft_id ?? null, target_device: targetDeviceId };
  const interpretationId = history.items.findLast(item => item.role === 'assistant')?.clarificationChoice?.id;
  const canRetry = !session?.operation?.abandoned && !pending
    && session?.operation?.draftVersion === (session?.draftVersion ?? 0)
    && ['cancel_not_confirmed', 'submit_failed', 'cancelling_previous', 'submitting_new'].includes(session?.operation?.state);
  async function choose(card, choice, label) {
    const currentCard = session?.pending?.id === card.id ? session.pending : card;
    await send(label, { type: 'confirm', choice, id: card.id,
      draft_id: card.draft_id ?? card.draftId ?? currentCard.draftId ?? null,
      draft_version: card.draft_version ?? card.draftVersion ?? currentCard.draftVersion ?? session?.draftVersion ?? 0 });
    if (choice === 'edit') composer.current?.focus();
  }
  const empty = !loading && !historyCount;
  return <>
    <div className="thread-info">
      <span className="device-tag"><span className="device-dot" />{device.name}</span>
      <span className="phase">本平台任务：{taskFeed.tasks.length} 项</span>
      {phase === 'dispatch_unknown' && <span className="phase">下发回执待核实</span>}
      {archived && <span className="phase">已归档</span>}
      {taskFeed.reconnecting && <span className="phase" role="status">正在重连任务状态</span>}
      {!archived && !empty && <button type="button" className="quiet" disabled={disabled || sending || loading}
        onClick={() => send('查看设备状态', { type: 'device_status' })}>查看设备状态</button>}
    </div>
    {loading ? <div className="loader">正在读取会话…</div> : empty && archived
      ? <div className="loader">没有历史消息</div> : empty ? <div className="welcome">
      <span className="welcome-mark" aria-hidden="true">✳</span>
      <p className="eyebrow">巡检工作台</p>
      <h1>今天想巡检哪里？</h1>
      <p className="welcome-copy">为 {device.name} 发起任务，或查询设备状态。</p>
      <div className="suggestions">{suggestions.map(([icon, label, action]) =>
        <button key={label} className="suggestion" onClick={() => {
          if (action) send(action.type === 'default_route' ? '使用默认巡检路线' : label,
            action.type === 'default_route' ? defaultRouteAction : action);
          else if (icon === 'clock') setAreaOpen(true);
          else setError('请从左侧打开已有任务会话，再查询检测结果、告警或图片。');
        }}><Icon name={icon} /><span>{label}</span><span className="suggestion-arrow">↗</span></button>
      )}</div>
    </div> : <div className="history-wrap">
      {history.before && <button className="older" disabled={paging} onClick={loadOlder}>{paging ? '正在加载…' : '加载更早的消息'}</button>}
      <Virtuoso ref={list} scrollerRef={scrollerRef} className="history" data={timelineWithCurrentCards(history.items)} firstItemIndex={history.first}
        initialTopMostItemIndex={!atBottom && state.scroll ? undefined : historyCount - 1} restoreStateFrom={!atBottom ? state.scroll ?? undefined : undefined}
        computeItemKey={(_index, item) => item.clientKey ?? item.id}
        atBottomStateChange={value => { bottom.current = value; set('atBottom', value); }}
        followOutput={isAtBottom => isAtBottom ? 'auto' : false}
        increaseViewportBy={180}
        itemContent={(_index, item) => <Message message={item} pendingId={pending?.id} archived={archived}
          locationChoiceId={session?.locationChoice?.id} pendingRouteEditId={session?.pendingRouteEdit?.id} onScope={setArea}
          taskDraft={taskDraft} conversationDeviceId={device.id} interpretationId={interpretationId}
          debug={debug} fallback={session?.fallback} confirmationDisabled={disabled} taskById={taskById} taskByDeviceId={taskByDeviceId}
          disabled={disabled || sending} onChoice={choose} onAction={send}
          ttsEnabled={Boolean(voiceConfig?.ttsEnabled)}
          speakingMessageId={ttsState.speakingMessageId}
          onReplay={msg => {
            voicePlayerRef.current?.unlock();
            voicePlayerRef.current?.replayMessage(msg);
          }}
          onStopSpeaking={() => voicePlayerRef.current?.stop()} />} />
      {!atBottom && <button className="latest" onClick={() => list.current?.scrollToIndex({ index: 'LAST', align: 'end' })}>↓ 最新消息</button>}
    </div>}
    <div className="composer-zone">
      {error && <div className="notice" role="status">{error}<button aria-label="关闭提示" onClick={() => setError('')}>×</button></div>}
      {voiceNotice && <div className="notice voice-notice" role="status"><span>{voiceNotice}</span><button type="button" aria-label="关闭语音提示" onClick={() => setVoiceNotice('')}>×</button></div>}
      {sending && <button type="button" className="quiet stop-generation" onClick={cancelRequest}>停止生成</button>}
      {lifecycle === 'failed' && state.lastSubmission && <button type="button" className="quiet" onClick={() => send(state.lastSubmission.text, state.lastSubmission.action)}>重试上一条请求</button>}
      {!archived && <form className="composer" onSubmit={event => { event.preventDefault(); if (voiceState === 'idle') send(draft); }}>
        <div className={'draft-target' + (targetDeviceId && targetDeviceId !== device.id ? ' draft-target--cross' : '')} role="status">
          本次目标设备：{targetDeviceName}
        </div>
        <textarea ref={composer} value={draft} onChange={event => { set('draft', event.target.value); if (voiceNotice) setVoiceNotice(''); }} rows={2} maxLength={1000}
          aria-label="消息" placeholder="给巡检助手发消息…"
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              if (voiceState === 'idle') send(draft);
            }
          }} />
        <div className="composer-actions">
          {!empty && phase === 'draft' && <button type="button" className="quiet" disabled={disabled || sending}
            onClick={() => send('使用默认巡检路线', defaultRouteAction)}>默认路线</button>}
          {canChooseArea && <button type="button" className="quiet" aria-expanded={areaOpen} onClick={() => setAreaOpen(!areaOpen)}><Icon name="map" size={16} />{area || '选择区域'}</button>}
          {phase === 'draft' && session && Object.keys(session.draft).length > 0 &&
            <button type="button" className="quiet" disabled={disabled || sending}
              onClick={() => send('核对当前草稿', { type: 'review_draft' })}>{canRetry ? '重新核对并重试' : '核对草稿'}</button>}
          {phase === 'draft' && canRetry && <button type="button" className="quiet" disabled={disabled || sending}
            onClick={() => send('放弃本次下发', { type: 'abandon_operation', id: session.operation.confirmationId })}>放弃本次下发</button>}
          {unfinished > 0 && <button type="button" className="quiet" disabled={disabled || sending}
            onClick={() => send('选择要取消的任务', { type: 'cancel_request' })}>取消任务</button>}
          <small className="composer-model" title={modelName ?? '未配置模型'}>{modelName ?? '未配置模型'}</small>
          <VoiceControls
            voiceConfig={voiceConfig}
            voiceState={voiceState}
            recordingTick={recordingTick}
            autoTts={autoTts}
            speaking={ttsState.speaking}
            disabled={disabled}
            sending={sending}
            loading={loading}
            archived={archived}
            onToggleAutoTts={handleToggleAutoTts}
            onStopSpeaking={() => voicePlayerRef.current?.stop()}
            onMicClick={handleMicClick}
          />
          <button type="submit" className="send" aria-label="发送" disabled={disabled || sending || loading || voiceState !== 'idle' || !draft.trim()}><Icon name="arrow" size={20} /></button>
        </div>
        {canChooseArea && areaOpen && <div className="area-picker">
          <select aria-label="点位名称限定区域" value={area} onChange={event => setArea(event.target.value)}>
            <option value="">不限区域</option>
            {areas.map(name => <option key={name}>{name}</option>)}
          </select>
          <button type="button" onClick={() => setAreaOpen(false)}>完成</button>
        </div>}
      </form>}
      <p className="footnote">{archived ? '已归档 · 历史记录' : request.state === 'queued' ? '排队中…' : sending ? '正在处理请求…' : '设备回执以对话中的记录为准'}</p>
    </div>
  </>;
}

function SessionIndicator({ state }) {
  const label = state.request.state === 'queued' ? '排队中' : state.request.state === 'pending' ? '处理中'
    : state.lifecycle === 'completed_unseen' ? '未读' : state.lifecycle === 'failed' ? '失败' : '';
  return label && <small className={'session-indicator session-indicator--' + state.lifecycle} role="status">{label}</small>;
}

export function App() {
  const [data, setData] = useState(null);
  const [failure, setFailure] = useState('');
  const [voiceConfig, setVoiceConfig] = useState(DEFAULT_VOICE_CONFIG);
  const [autoTts, setAutoTts] = useState(readAutoTtsPreference);
  const [selection, setSelection] = useState(() => {
    try {
      return typeof sessionStorage !== 'undefined'
        ? JSON.parse(sessionStorage.getItem('inspection-selection') ?? 'null')
        : null;
    } catch { return null; }
  });
  const [debug, setDebug] = useState(() => {
    try {
      return typeof localStorage !== 'undefined' && localStorage.getItem('inspection-debug') === '1';
    } catch { return false; }
  });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const selectionRef = useRef(selection);
  useEffect(() => {
    selectionRef.current = selection;
    try {
      if (typeof sessionStorage === 'undefined') return;
      if (selection?.id) sessionStorage.setItem('inspection-selection', JSON.stringify({ id: selection.id, deviceId: selection.deviceId, key: selection.id }));
      else sessionStorage.removeItem('inspection-selection');
    } catch {
      // ignore storage errors
    }
  }, [selection]);
  useEffect(() => {
    let active = true;
    fetch('/api/voice/config')
      .then(res => (res.ok ? res.json() : null))
      .then(cfg => {
        if (!active || !cfg || typeof cfg !== 'object') return;
        setVoiceConfig({
          enabled: Boolean(cfg.enabled),
          asrEnabled: Boolean(cfg.asrEnabled),
          ttsEnabled: Boolean(cfg.ttsEnabled),
          maxDurationSec: Number.isFinite(cfg.maxDurationSec) ? cfg.maxDurationSec : 60,
          maxTextChars: Number.isFinite(cfg.maxTextChars) ? cfg.maxTextChars : 400
        });
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);
  function toggleAutoTts() {
    setAutoTts(previous => {
      const next = !previous;
      writeAutoTtsPreference(next);
      return next;
    });
  }
  const [, setSessionRevision] = useState(0);
  useEffect(() => sessionStore.subscribe(() => setSessionRevision(value => value + 1)), []);
  const [removing, setRemoving] = useState(false);
  const [sidebar, setSidebar] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [archivedChats, setArchivedChats] = useState(null);
  const [archiveError, setArchiveError] = useState('');
  const [archiveRevision, setArchiveRevision] = useState(0);
  const [chatMenu, setChatMenu] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const menuRef = useRef(null);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [taskRevision, setTaskRevision] = useState(0);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [scheduleNotice, setScheduleNotice] = useState(null);
  const lastScheduleNotice = useRef(null);
  const reloadingRef = useRef(false);
  const catalogLoadedRef = useRef(false);
  async function reload(forceCatalog = false) {
    if (reloadingRef.current) return;
    reloadingRef.current = true;
    try {
      const needCatalog = forceCatalog || !catalogLoadedRef.current;
      const next = await json('/api/chats' + (needCatalog ? '' : '?chatsOnly=1'));
      if (next.catalog) catalogLoadedRef.current = true;
      for (const chat of next.chats) {
        const state = sessionStore.get(chat.id);
        if (!state.localRequest && chat.request) {
          const previous = state.request;
          const stalePending = previous.client_request_id === chat.request.client_request_id
            && ['completed', 'failed', 'cancelled'].includes(previous.state);
          if (['pending', 'queued'].includes(chat.request.state) && !stalePending) {
            sessionStore.update(chat.id, { request: chat.request, lifecycle: chat.request.state });
          } else if (['pending', 'queued'].includes(previous.state)) {
            sessionStore.complete(chat.id, chat.request);
          } else if (previous.client_request_id !== chat.request.client_request_id) {
            sessionStore.update(chat.id, { request: chat.request, lifecycle: chat.request.state === 'failed' ? 'failed' : 'idle' });
          }
        }
      }
      setData(previous => ({ ...previous, ...next, catalog: next.catalog ?? previous?.catalog }));
      setFailure('');
    } catch (err) { setFailure(err.message); }
    finally { reloadingRef.current = false; }
  }
  useEffect(() => {
    let active = true;
    let timer;
    const schedule = () => {
      clearTimeout(timer);
      if (!active || document.visibilityState === 'hidden') return;
      const interval = sessionStore.hasActiveRequest() ? 2000 : 10000;
      timer = setTimeout(async () => {
        await reload();
        schedule();
      }, interval);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') { void reload().then(schedule); }
      else clearTimeout(timer);
    };
    void reload(true).then(schedule);
    document.addEventListener('visibilitychange', onVisibility);
    return () => { active = false; clearTimeout(timer); document.removeEventListener('visibilitychange', onVisibility); };
  }, []);
  useEffect(() => {
    if (!showArchived) return;
    let current = true;
    setArchiveError('');
    json('/api/chats?archived=1')
      .then(result => { if (current) setArchivedChats(result.chats); })
      .catch(error => { if (current) setArchiveError(error.message); });
    return () => { current = false; };
  }, [showArchived, archiveRevision]);
  useEffect(() => {
    if (!chatMenu) return;
    menuRef.current?.querySelector('button')?.focus({ preventScroll: true });
    const close = () => setChatMenu(null);
    const outside = event => { if (!menuRef.current?.contains(event.target)) close(); };
    const escape = event => {
      if (event.key !== 'Escape') return;
      close();
      chatMenu.anchor.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [chatMenu]);
  useEffect(() => {
    let current = true;
    async function checkScheduleNotices() {
      try {
        const { notifications } = await json('/api/schedules/notifications');
        if (!current) return;
        const latest = notifications[0];
        if (lastScheduleNotice.current !== null && latest && latest.id !== lastScheduleNotice.current) {
          setScheduleNotice(latest);
        }
        lastScheduleNotice.current = latest?.id ?? '0';
      } catch { /* The schedule page reports connectivity errors when opened. */ }
    }
    void checkScheduleNotices();
    const timer = setInterval(checkScheduleNotices, 10_000);
    return () => { current = false; clearInterval(timer); };
  }, []);
  if (!data) return <main className="loader">{failure || '正在加载巡检工作台…'}</main>;
  const selectedDevice = data.catalog.devices.find(device => device.id === selection?.deviceId) ?? data.catalog.devices[0];
  if (!selectedDevice) return <main className="loader">尚未配置网关设备。请配置 GATEWAY_DEVICES 后重新启动智能体。</main>;
  const controlsBusy = removing;
  const focused = selection?.id;
  const visibleChats = showArchived ? archivedChats ?? [] : data.chats;
  const menuChat = visibleChats.find(chat => chat.id === chatMenu?.id);
  function openChatMenu(event, chat, fromKeyboard = false) {
    if (controlsBusy || (!chat.canArchive && !chat.canDelete)) return;
    event.preventDefault();
    const anchor = event.currentTarget;
    const rect = anchor.getBoundingClientRect();
    setChatMenu({ id: chat.id, anchor,
      x: fromKeyboard ? rect.left : event.clientX, y: fromKeyboard ? rect.bottom : event.clientY });
  }
  function select(deviceId, id = null) {
    setSchedulesOpen(false);
    const next = { deviceId, id, key: id ?? 'new-' + createClientId() };
    selectionRef.current = next;
    sessionStore.select(next.key);
    setSelection(next);
    setSidebar(false);
  }
  function requestDelete(chat) {
    chatMenu?.anchor.focus({ preventScroll: true });
    setChatMenu(null);
    if (!controlsBusy) setDeleteTarget({ chat, error: '' });
  }
  async function closeChat(chat, archive) {
    chatMenu?.anchor.focus({ preventScroll: true });
    setChatMenu(null);
    if (controlsBusy) return;
    setRemoving(true);
    setFailure('');
    if (!archive) setDeleteTarget({ chat, error: '' });
    try {
      const path = '/api/chats/' + chat.id + (archive ? '/archive' : '');
      const response = await fetch(path, { method: archive ? 'POST' : 'DELETE' });
      if (!response.ok) throw new Error((await response.json()).error ?? '会话操作失败。');
      if (focused === chat.id || selection?.id === chat.id) select(chat.deviceId, archive ? chat.id : null);
      setData(previous => ({ ...previous, chats: previous.chats.filter(item => item.id !== chat.id) }));
      setArchivedChats(previous => previous?.filter(item => item.id !== chat.id) ?? null);
      if (!archive) sessionStore.remove(chat.id);
      setArchiveRevision(value => value + 1);
      setTaskRevision(value => value + 1);
      if (!archive) setDeleteTarget(null);
    } catch (error) {
      if (archive) setFailure(error.message);
      else setDeleteTarget({ chat, error: error.message });
    } finally {
      setRemoving(false);
    }
  }
  return <div className="app-shell">
    {sidebar && <button className="backdrop" aria-label="关闭会话列表" onClick={() => setSidebar(false)} />}
    <aside className={'sidebar' + (sidebar ? ' open' : '')} aria-label="设备及任务会话">
      <div className="brand"><span className="brand-mark">✳</span><div><strong>巡检助手</strong><small>设备任务工作台</small></div></div>
      <button className="new-chat" onClick={() => select(selectedDevice.id)}><Icon name="plus" />新建任务</button>
      {failure && <p className="sidebar-error" role="status">{failure}</p>}
      <div className="device-groups">
        <div className="sidebar-list-header">
          <p className="sidebar-label">{showArchived ? '已归档会话' : '设备与任务'}</p>
          <button type="button" className="quiet" onClick={() => { setChatMenu(null); setShowArchived(value => !value); }}>
            {showArchived ? '返回会话' : '已归档'}</button>
        </div>
        {showArchived && (archiveError || !archivedChats || !archivedChats.length) &&
          <p className="sidebar-label" role="status">{archiveError || (archivedChats ? '暂无归档会话' : '正在读取归档会话…')}</p>}
        {data.catalog.devices.map(device => <section className="device-group" key={device.id}>
          <div className={'device-row' + (device.id === selectedDevice.id ? ' selected' : '')}>
            <button className="device-select" onClick={() => select(device.id)}><span className="device-dot" />{device.name}</button>
            <button className="device-add" aria-label={device.name + '新建任务'} onClick={() => select(device.id)}><Icon name="plus" size={16} /></button>
          </div>
          {visibleChats.filter(chat => chat.deviceId === device.id).map(chat => (
            <div key={chat.id} className="chat-row">
              <button className="chat-link" aria-current={focused === chat.id}
                aria-haspopup={chat.canArchive || chat.canDelete ? 'menu' : undefined}
                title={chat.title || '新任务'} onClick={() => select(device.id, chat.id)}
                onContextMenu={event => openChatMenu(event, chat)}
                onKeyDown={event => {
                  if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openChatMenu(event, chat, true);
                }}><Icon name="chat" size={15} /><span>{chat.title || '新任务'}</span><SessionIndicator state={sessionStore.get(chat.id)} /></button>
            </div>
          ))}
        </section>)}
      </div>
      <button type="button" className="quiet settings-toggle" onClick={() => setSettingsOpen(value => !value)}>设置</button>
      {settingsOpen && <label className="debug-setting"><input type="checkbox" checked={debug} onChange={event => {
        setDebug(event.target.checked);
        try {
          if (typeof localStorage !== 'undefined') localStorage.setItem('inspection-debug', event.target.checked ? '1' : '0');
        } catch {}
      }} />显示调试信息</label>}
      <div className="sidebar-footer"><span className="local-indicator" /> {data.catalog.environment === 'live' ? '网关接入' : '本地模拟'} <small>{data.mode === 'model' ? '模型解析' : '仅页面操作'}</small></div>
    </aside>
    {menuChat && !controlsBusy && <div className="chat-context-menu" role="menu" aria-label="会话操作" ref={menuRef}
      style={{ left: `clamp(8px, ${chatMenu.x}px, calc(100vw - 156px))`, top: `clamp(8px, ${chatMenu.y}px, calc(100vh - 96px))` }}
      onKeyDown={event => {
        if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        const buttons = [...event.currentTarget.querySelectorAll('button')];
        const step = event.key === 'ArrowDown' ? 1 : -1;
        buttons[(buttons.indexOf(event.target) + step + buttons.length) % buttons.length]?.focus();
      }}>
      {menuChat.canArchive && <button type="button" role="menuitem" onClick={() => closeChat(menuChat, true)}>
        <Icon name="panel" size={15} />归档会话</button>}
      {menuChat.canDelete && <button type="button" role="menuitem" onClick={() => requestDelete(menuChat)}>
        <Icon name="trash" size={15} />删除会话</button>}
    </div>}
    <main className="workspace">
      <header className="workspace-header"><button className="mobile-menu" aria-label="打开会话列表" onClick={() => setSidebar(true)}><Icon name="panel" /></button><span>巡检对话</span>
        <button className="task-toggle" disabled={controlsBusy} aria-expanded={schedulesOpen} onClick={() => {
          if (!schedulesOpen && focused) setSelection(previous => ({ ...previous, deviceId: selectedDevice.id, id: focused }));
          setTasksOpen(false);
          if (!schedulesOpen) sessionStore.select(null);
          setSchedulesOpen(value => !value);
        }}>定时任务</button>
        <button className="task-toggle" aria-expanded={tasksOpen} onClick={() => { setSchedulesOpen(false); setTasksOpen(value => !value); }}><Icon name="panel" size={16} />任务面板</button></header>
      {scheduleNotice && <div className="notice schedule-notice" role="status">
        <span>{scheduleNotice.detail.text}</span>
        <button type="button" aria-label="关闭通知" onClick={() => setScheduleNotice(null)}>×</button>
      </div>}
      {schedulesOpen ? <SchedulePanel catalog={data.catalog} deviceId={selectedDevice.id} onClose={() => setSchedulesOpen(false)} /> :
        <Thread key={selection?.key ?? 'initial'} selection={selection ?? { id: null, key: 'initial' }} device={selectedDevice} catalog={data.catalog}
        modelName={data.modelName} disabled={removing} debug={debug} voiceConfig={voiceConfig} autoTts={autoTts} onToggleAutoTts={toggleAutoTts} onUpdate={() => reload()}
        onCreated={(key, id, deviceId) => {
          const selected = selectionRef.current;
          if ((selected?.key ?? 'initial') === key) {
            const next = { key, id, deviceId };
            selectionRef.current = next;
            setSelection(next);
          }
          reload();
        }}
        onTaskChange={(id, tasks) => {
          setTaskRevision(value => value + 1);
          if (!tasks.length) return;
          const canDelete = tasks.every(task => terminalTask(task.status));
          const update = chats => chats?.map(chat => chat.id === id ? { ...chat, canDelete } : chat);
          setData(previous => ({ ...previous, chats: update(previous.chats) }));
          setArchivedChats(update);
        }} />}
      {tasksOpen && <TaskPanel key={selectedDevice.id} device={selectedDevice} busy={controlsBusy} revision={taskRevision} onClose={() => setTasksOpen(false)}
        onOpen={(id, chatDeviceId) => { select(chatDeviceId ?? selectedDevice.id, id); setTasksOpen(false); }} />}
    </main>
    {deleteTarget && <DeleteChatDialog {...deleteTarget} busy={removing}
      onCancel={() => setDeleteTarget(null)} onConfirm={() => closeChat(deleteTarget.chat, false)} />}
  </div>;
}

if (typeof document !== 'undefined') {
  const rootEl = document.getElementById('root');
  if (rootEl) createRoot(rootEl).render(<App />);
}

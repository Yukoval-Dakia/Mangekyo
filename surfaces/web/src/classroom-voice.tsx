import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Icon } from './icons';
import { cloudAudioPlayer } from './shared/cloud-tts';
import { stopActiveSpeech, useLocalSpeech } from './shared/local-speech';
import { Button } from './ui';

export const ReadAloudPurposeContext = createContext<'turn_only' | undefined>(undefined);

export function playReadAloudChunk(chunk: string, purpose: 'turn_only' | undefined, onEnded: (completed: boolean) => void): boolean {
  if (typeof Audio === 'undefined') return false;
  void cloudAudioPlayer.play(chunk, { ...(purpose ? { purpose } : {}), onEnded });
  return true;
}

type Recognition = {
  lang: string; interimResults?: boolean; start(): void; stop(): void; abort(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
};

function recognizer() {
  if (typeof window === 'undefined') return undefined;
  const w = window as Window & { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

function useStopOnHide(onStop: () => void, resetKey?: string) {
  useEffect(() => {
    const onVis = () => {
      if (document.hidden) onStop();
    };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pagehide', onStop);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pagehide', onStop);
      onStop();
    };
  }, [onStop, resetKey]);
}

function splitSpeechChunks(raw: string): string[] {
  const cleaned = raw.replace(/```[\s\S]*?```/g, ' 代码段已略过。 ').replace(/[#*_`>]/g, '').trim();
  if (!cleaned) return [];
  return cleaned.split(/(?<=[。！？；.!?\n])\s*/u).filter(Boolean).flatMap(part => {
    if (part.length <= 160) return [part];
    const slices: string[] = [];
    for (let i = 0; i < part.length; i += 140) slices.push(part.slice(i, i + 140));
    return slices;
  });
}

const speakerIcon = (
  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M11 5 6 9H3v6h3l5 4V5ZM15.5 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" />
  </svg>
);

export function Dictation({ append, compact = false }: { append(text: string): void; compact?: boolean | undefined }) {
  const active = useRef<Recognition | null>(null);
  const [state, setState] = useState({ listening: false, interim: '', notice: '' });
  const callback = useRef(append);
  callback.current = append;

  const stopRec = useCallback(() => {
    const cur = active.current;
    active.current = null;
    cur?.abort();
    setState(s => (s.listening || s.interim ? { ...s, listening: false, interim: '' } : s));
  }, []);
  useStopOnHide(stopRec);

  function toggle() {
    if (active.current) return active.current.stop();
    const Engine = recognizer();
    if (!Engine) return;
    const rec = new Engine();
    rec.lang = 'zh-CN';
    rec.interimResults = true;
    rec.onresult = event => {
      if (active.current !== rec) return;
      let finalText = '';
      let preview = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const piece = event.results[i];
        if (!piece) continue;
        if (piece.isFinal) finalText += piece[0].transcript;
        else preview += piece[0].transcript;
      }
      setState(s => ({ ...s, interim: preview.trim() }));
      if (finalText.trim()) callback.current(finalText.trim());
    };
    rec.onerror = event => {
      if (active.current !== rec) return;
      setState(s => ({ ...s, interim: '', notice: event.error === 'not-allowed' ? '麦克风未获授权，可继续打字。' : '未能完成转写，可重试或继续打字。' }));
    };
    rec.onend = () => {
      if (active.current === rec) stopRec();
    };
    try {
      active.current = rec;
      rec.start();
      setState({ listening: true, interim: '', notice: '' });
    } catch {
      active.current = null;
      setState(s => ({ ...s, notice: '无法开始口述，请检查麦克风权限。' }));
    }
  }

  const supported = Boolean(recognizer());
  if (compact && !supported) return null;
  return (
    <div className="cl-dictation">
      <Button
        variant={state.listening ? 'danger' : compact ? 'text' : 'tonal'} size="sm" disabled={!supported} aria-pressed={state.listening}
        icon={state.listening ? <span className="cl-rec-dot" aria-hidden="true" /> : <Icon name="mic" />} onClick={toggle}
      >{state.listening ? '结束口述' : compact ? '口述' : '口述输入'}</Button>
      {state.interim && <span className="cl-voice-note" role="status">{state.interim}</span>}
      {!state.interim && state.listening && <small className="cl-voice-note">正在聆听，可编辑后发送…</small>}
      {!compact && !supported && <small className="cl-voice-note">当前浏览器不支持口述，可用系统听写。</small>}
      {state.notice && <small className="cl-voice-note" role="status">{state.notice}</small>}
    </div>
  );
}

export function ReadAloud({
  text, compact = false, stepTitle, purpose,
}: { text: string; compact?: boolean | undefined; stepTitle?: string | undefined; purpose?: 'turn_only' | undefined }) {
  const effectivePurpose = purpose ?? useContext(ReadAloudPurposeContext);
  const { status, voice, stop: stopHook } = useLocalSpeech(text);
  const [reading, setReading] = useState(false);
  const [notice, report] = useState('');
  const queue = useRef({ cancelled: true, index: 0, chunks: [] as string[] });

  const finishQueue = () => {
    queue.current.cancelled = true;
    setReading(false);
  };
  const stop = useCallback(() => {
    finishQueue();
    stopHook();
    stopActiveSpeech();
  }, [stopHook]);
  useStopOnHide(stop, text);

  if (typeof Audio === 'undefined') return null;

  function playNext() {
    const s = queue.current;
    const chunk = !s.cancelled && voice ? s.chunks[s.index] : undefined;
    if (!chunk || !voice) return finishQueue();
    const started = playReadAloudChunk(chunk, effectivePurpose, done => {
      if (s.cancelled) return;
      if (!done) return finishQueue();
      s.index += 1;
      playNext();
    });
    if (!started) finishQueue();
  }

  function toggle() {
    if (reading) return stop();
    if (status === 'loading') return report('正在加载本机语音…');
    if (!voice) return report('本机暂无匹配的离线朗读声音。');
    const chunks = splitSpeechChunks(text);
    if (!chunks.length) return;
    report('');
    queue.current = { cancelled: false, index: 0, chunks };
    setReading(true);
    playNext();
  }

  return (
    <span className="cl-voice-read">
      <Button
        variant={reading ? 'tonal' : 'text'} size="sm" disabled={status === 'unavailable'} aria-pressed={reading}
        aria-label={reading ? `停止朗读${stepTitle ? `「${stepTitle}」` : ''}` : `朗读${stepTitle ? `「${stepTitle}」` : '回复'}`}
        icon={reading ? <span className="cl-eq" aria-hidden="true"><i /><i /><i /></span> : speakerIcon} onClick={toggle}
      >{reading ? '停止' : compact ? '朗读' : '朗读回复'}</Button>
      {notice && <small className="cl-voice-note" role="status">{notice}</small>}
    </span>
  );
}

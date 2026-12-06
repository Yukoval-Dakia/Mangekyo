import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from './icons';
import { speakLocal, stopActiveSpeech, useLocalSpeech } from './shared/local-speech';
import { Button } from './ui';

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

/** 按句末标点切分 <=160 字短句，规避 Chromium 长句 ~15s 静默截断。 */
function splitSpeechChunks(raw: string): string[] {
  const cleaned = raw.replace(/```[\s\S]*?```/g, ' 代码段已略过。 ').replace(/[#*_`>]/g, '').trim();
  if (!cleaned) return [];
  const chunks: string[] = [];
  for (const part of cleaned.split(/(?<=[。！？；.!?\n])\s*/u).filter(Boolean)) {
    if (part.length <= 160) chunks.push(part);
    else for (let i = 0; i < part.length; i += 140) chunks.push(part.slice(i, i + 140));
  }
  return chunks;
}

const speakerIcon = (
  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M11 5 6 9H3v6h3l5 4V5ZM15.5 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" />
  </svg>
);

export function Dictation({ append, compact = false }: { append(text: string): void; compact?: boolean | undefined }) {
  const active = useRef<Recognition | null>(null);
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState('');
  const [notice, report] = useState('');
  const callback = useRef(append);
  callback.current = append;

  useEffect(() => {
    const abort = () => { const cur = active.current; active.current = null; cur?.abort(); setListening(false); setInterim(''); };
    const onVis = () => { if (document.hidden) abort(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pagehide', abort);
    return () => { document.removeEventListener('visibilitychange', onVis); window.removeEventListener('pagehide', abort); abort(); };
  }, []);

  function toggle() {
    if (active.current) { active.current.stop(); return; }
    const Engine = recognizer();
    if (!Engine) return;
    const rec = new Engine();
    rec.lang = 'zh-CN';
    rec.interimResults = true;
    rec.onresult = event => {
      if (active.current !== rec) return;
      let finalText = '', preview = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const piece = event.results[i];
        if (!piece) continue;
        if (piece.isFinal) finalText += piece[0].transcript; else preview += piece[0].transcript;
      }
      setInterim(preview.trim());
      if (finalText.trim()) callback.current(finalText.trim());
    };
    rec.onerror = event => {
      if (active.current === rec) {
        setInterim('');
        report(event.error === 'not-allowed' ? '麦克风未获授权，可继续打字。' : '未能完成转写，可重试或继续打字。');
      }
    };
    rec.onend = () => { if (active.current === rec) { active.current = null; setListening(false); setInterim(''); } };
    try { active.current = rec; rec.start(); setListening(true); report(''); }
    catch { active.current = null; report('无法开始口述，请检查麦克风权限。'); }
  }

  const supported = Boolean(recognizer());
  if (compact && !supported) return null;
  return (
    <div className="cl-dictation">
      <Button variant={listening ? 'danger' : compact ? 'text' : 'tonal'} size="sm" disabled={!supported} aria-pressed={listening}
        icon={listening ? <span className="cl-rec-dot" aria-hidden="true" /> : <Icon name="mic" />} onClick={toggle}>
        {listening ? '结束口述' : compact ? '口述' : '口述输入'}
      </Button>
      {interim && <span className="cl-voice-note" role="status">{interim}</span>}
      {!interim && listening && <small className="cl-voice-note">正在聆听，可编辑后发送…</small>}
      {!compact && !supported && <small className="cl-voice-note">当前浏览器不支持口述，可用系统听写。</small>}
      {notice && <small className="cl-voice-note" role="status">{notice}</small>}
    </div>
  );
}

export function ReadAloud({ text, compact = false, stepTitle }: { text: string; compact?: boolean | undefined; stepTitle?: string | undefined }) {
  const { status, voice, stop: stopHook } = useLocalSpeech(text);
  const [reading, setReading] = useState(false);
  const [notice, report] = useState('');
  const queue = useRef({ cancelled: true, index: 0, chunks: [] as string[] });

  const stop = useCallback(() => {
    queue.current.cancelled = true;
    setReading(false);
    stopHook();
    stopActiveSpeech();
  }, [stopHook]);

  useEffect(() => {
    const onVis = () => { if (document.hidden) stop(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pagehide', stop);
    return () => { document.removeEventListener('visibilitychange', onVis); window.removeEventListener('pagehide', stop); stop(); };
  }, [stop, text]);

  if (typeof Audio === 'undefined') return null;

  function playNext() {
    const s = queue.current;
    if (s.cancelled || !voice) return;
    const chunk = s.chunks[s.index];
    if (!chunk) { s.cancelled = true; setReading(false); return; }
    const cancel = speakLocal(chunk, voice, done => {
      if (s.cancelled) return;
      if (done) { s.index += 1; playNext(); } else { s.cancelled = true; setReading(false); }
    });
    if (!cancel) { s.cancelled = true; setReading(false); }
  }

  function toggle() {
    if (reading) { stop(); return; }
    if (status === 'loading') { report('正在加载本机语音…'); return; }
    if (!voice) { report('本机暂无匹配的离线朗读声音。'); return; }
    const chunks = splitSpeechChunks(text);
    if (!chunks.length) return;
    report('');
    queue.current = { cancelled: false, index: 0, chunks };
    setReading(true);
    playNext();
  }

  return (
    <span className="cl-voice-read">
      <Button variant={reading ? 'tonal' : 'text'} size="sm" disabled={status === 'unavailable'} aria-pressed={reading}
        aria-label={reading ? `停止朗读${stepTitle ? `「${stepTitle}」` : ''}` : `朗读${stepTitle ? `「${stepTitle}」` : '回复'}`}
        icon={reading ? <span className="cl-eq" aria-hidden="true"><i /><i /><i /></span> : speakerIcon} onClick={toggle}>
        {reading ? '停止' : compact ? '朗读' : '朗读回复'}
      </Button>
      {notice && <small className="cl-voice-note" role="status">{notice}</small>}
    </span>
  );
}

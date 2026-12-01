import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';
import { Icon } from '../icons';
export { ReadAloud as SpeechReadAloudButton } from '../classroom-voice';

type Recognition = {
  lang: string;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
};
type Recording = { cancel(): void; stop(): void };

function audioBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.readAsDataURL(blob);
  });
}

export function SpeechDictationButton({ append, disabled, send }: {
  append(text: string): void;
  disabled: boolean;
  send: ReactNode;
}) {
  const browser = window as Window & {
    SpeechRecognition?: new () => Recognition;
    webkitSpeechRecognition?: new () => Recognition;
  };
  const Engine = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
  const canRecord = typeof MediaRecorder !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);
  const active = useRef<Recording | null>(null);
  const [phase, setPhase] = useState<'idle' | 'starting' | 'listening' | 'transcribing'>('idle');
  const [useRecording, setUseRecording] = useState(!Engine);
  const [notice, setNotice] = useState('');
  const [draft, setDraft] = useState<string>();
  const listening = phase === 'listening';
  const label = listening ? '结束口述' : phase === 'starting' ? '等待麦克风' : phase === 'transcribing' ? '转写中' : '口述输入';

  useEffect(() => {
    if (!disabled || !active.current) return;
    active.current.cancel();
    active.current = null;
    setPhase('idle');
  }, [disabled]);

  useEffect(() => {
    const cancel = () => { active.current?.cancel(); active.current = null; setPhase('idle'); };
    const hide = () => { if (document.hidden) cancel(); };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', cancel);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', cancel);
      active.current?.cancel();
      active.current = null;
    };
  }, []);

  async function start() {
    setNotice('');
    const abort = new AbortController();
    let release = () => {};
    let stop = () => {};
    const job: Recording = { cancel: () => { abort.abort(); release(); }, stop: () => stop() };
    active.current = job;
    setPhase('starting');
    let deadline: ReturnType<typeof setTimeout> | undefined;
    function finish(text?: string, error?: string) {
      clearTimeout(deadline);
      if (active.current !== job) return;
      active.current = null;
      setPhase('idle');
      if (text?.trim()) setDraft(text.trim().slice(0, 4000));
      else setNotice(error ?? '没有识别到文字，可重试或继续打字。');
    }
    try {
      if (Engine && !useRecording) {
        const recognition = new Engine();
        let text = '';
        recognition.lang = 'zh-CN';
        release = () => { clearTimeout(deadline); recognition.abort(); };
        stop = () => recognition.stop();
        recognition.onresult = event => {
          text = Array.from(event.results).filter(result => result.isFinal).map(result => result[0].transcript).join('');
        };
        recognition.onend = () => finish(text);
        recognition.onerror = event => {
          finish(undefined, event.error === 'not-allowed' ? '麦克风未获授权，可继续打字。' :
            '浏览器未能转写。可重试、改用录音转写或继续打字。');
        };
        recognition.start();
      } else {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        release = () => stream.getTracks().forEach(track => track.stop());
        if (abort.signal.aborted) { release(); return; }
        const mimeType = ['audio/webm', 'audio/ogg', 'audio/mp4'].find(type => MediaRecorder.isTypeSupported(type));
        if (!mimeType) { release(); finish(undefined, '此浏览器无法录制本站支持的音频格式。'); return; }
        const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 32_000 });
        const chunks: Blob[] = [];
        let size = 0;
        stop = () => {
          if (recorder.state === 'recording') recorder.stop();
          release();
          clearTimeout(deadline);
        };
        recorder.ondataavailable = ({ data }) => {
          if (abort.signal.aborted) return;
          size += data.size;
          if (size <= 737_280) chunks.push(data);
          else { stop(); chunks.length = 0; finish(undefined, '录音超过大小限制，请缩短后重试。'); }
        };
        recorder.onerror = () => { stop(); finish(undefined, '无法录制语音，请检查麦克风。'); };
        recorder.onstop = async () => {
          release();
          if (abort.signal.aborted || active.current !== job) { chunks.length = 0; return; }
          setPhase('transcribing');
          try {
            const blob = new Blob(chunks, { type: mimeType });
            chunks.length = 0;
            const audio = await audioBase64(blob);
            if (abort.signal.aborted) return;
            const result = await api<{ text: string }>('/speech/transcribe', {
              method: 'POST', body: { audio, mimeType, retainAudio: false }, signal: abort.signal,
            });
            finish(result.text);
          } catch (error) { finish(undefined, error instanceof Error ? error.message : '暂时无法转写录音。'); }
        };
        recorder.start(1000);
        job.cancel = () => { abort.abort(); chunks.length = 0; stop(); };
      }
      deadline = setTimeout(() => job.stop(), 30_000);
      setPhase('listening');
    } catch {
      release();
      finish(undefined, '无法开始口述，请检查麦克风权限或继续打字。');
    }
  }

  return <>
    {draft !== undefined && <div>
    <label>口述转写草稿，确认或修改后填入
      <textarea rows={2} maxLength={4000} value={draft} onChange={e => setDraft(e.target.value)} />
    </label>
    <button type="button" className="tonal-button" disabled={disabled || !draft.trim()} onClick={() => { append(draft.trim()); setDraft(undefined); }}>确认填入</button>
    <button type="button" className="text-button" onClick={() => setDraft(undefined)}>丢弃</button>
    </div>}
    {notice && <div role="status">
      <small>{notice}</small>
      {Engine && canRecord && !useRecording && <button type="button" className="text-button"
        onClick={() => { setUseRecording(true); setNotice('录音会发送给转写服务，本站不保存音频。'); }}>改用录音转写</button>}
    </div>}
    <div className="companion-composer-bar">
      <button
        type="button"
        className="companion-icon-button companion-icon-button--mic"
        data-listening={listening || undefined}
        aria-pressed={listening}
        aria-label={label}
        title={label}
        disabled={disabled || draft !== undefined || phase === 'starting' || phase === 'transcribing' || (!Engine && !canRecord)}
        onClick={() => active.current ? active.current.stop() : void start()}
      >
        {listening ? <span className="companion-recording-dot" /> : <Icon name="mic" />}
      </button>
      {send}
    </div>
  </>;
}

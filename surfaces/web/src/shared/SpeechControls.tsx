import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';
import { observedDeletionWatermark, subscribeDeletionWatermark } from '../deletion-watermark';
import { Icon } from '../icons';
import { cloudAudioPlayer } from './cloud-tts';
export { ReadAloud as SpeechReadAloudButton } from '../classroom-voice';

type Recording = { cancel(): void; stop(): void };
const targetRate = 16_000;
const maxSeconds = 20;

function encodeWav(samples: Float32Array, rate: number): Promise<string> {
  const step = rate / targetRate;
  const length = Math.min(targetRate * maxSeconds, Math.floor(samples.length / step));
  if (!length) return Promise.reject(new Error('没有录到语音，请按住麦克风再说。'));
  const bytes = new ArrayBuffer(44 + length * 2);
  const view = new DataView(bytes);
  view.setUint32(0, 0x52494646); // RIFF
  view.setUint32(4, bytes.byteLength - 8, true);
  view.setUint32(8, 0x57415645); // WAVE
  view.setUint32(12, 0x666d7420); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x64617461); // data
  view.setUint32(40, length * 2, true);
  for (let i = 0; i < length; i += 1) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.floor((i + 1) * step));
    let sum = 0;
    for (let j = start; j < end; j += 1) sum += samples[j] ?? 0;
    view.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, (sum * 32768) / (end - start))), true);
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.readAsDataURL(new Blob([bytes], { type: 'audio/wav' }));
  });
}

export function SpeechDictationButton({ append, disabled, send }: { append(text: string): void; disabled: boolean; send: ReactNode }) {
  const canRecord = typeof AudioContext !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);
  const active = useRef<Recording | null>(null);
  const [phase, setPhase] = useState<'idle' | 'starting' | 'listening' | 'transcribing'>('idle');
  const [notice, setNotice] = useState('');
  const [draft, setDraft] = useState<string>();
  const listening = phase === 'listening';
  const label = listening ? '松开转写' : phase === 'starting' ? '等待麦克风' : phase === 'transcribing' ? '转写中' : '按住口述';

  useEffect(() => {
    if (disabled) active.current?.cancel();
  }, [disabled]);
  useEffect(() => {
    const cancel = () => active.current?.cancel();
    const hide = () => {
      if (document.hidden) cancel();
    };
    let generation = observedDeletionWatermark();
    const unsubscribe = subscribeDeletionWatermark(() => {
      const current = observedDeletionWatermark();
      if (current !== generation) cancel();
      generation = current;
    });
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('blur', cancel);
    window.addEventListener('pagehide', cancel);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('blur', cancel);
      window.removeEventListener('pagehide', cancel);
      unsubscribe();
      cancel();
    };
  }, []);

  async function start() {
    if (disabled || !canRecord || active.current || document.hidden || !document.hasFocus()) return;
    cloudAudioPlayer.stop();
    setNotice('');
    setPhase('starting');
    const abort = new AbortController();
    const watermark = observedDeletionWatermark();
    let stream: MediaStream | undefined;
    let context: AudioContext | undefined;
    let recorder: ScriptProcessorNode | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let checkingCare = false;
    const careTimer = setInterval(async () => {
      if (checkingCare || abort.signal.aborted) return;
      checkingCare = true;
      try {
        const result = await api<{ pause: { active: boolean } }>('/care/support', { cache: 'no-store', signal: abort.signal });
        if (result.pause.active) job.cancel();
      } catch {
        /* The host checks carePause again before transcription. */
      } finally {
        checkingCare = false;
      }
    }, 1000);
    const release = () => {
      clearTimeout(deadline);
      stream?.getTracks().forEach(track => track.stop());
      if (recorder) {
        recorder.onaudioprocess = null;
        recorder.disconnect();
        recorder = undefined;
      }
      if (context && context.state !== 'closed') void context.close().catch(() => {});
      context = undefined;
    };
    function finish(text?: string, error?: string) {
      release();
      clearInterval(careTimer);
      if (active.current !== job) return;
      active.current = null;
      setPhase('idle');
      if (text?.trim()) setDraft(text.trim().slice(0, 4000));
      else if (!abort.signal.aborted) setNotice(error ?? '没有识别到文字，可继续打字。');
    }
    const job: Recording = {
      cancel: () => {
        abort.abort();
        finish();
      },
      stop: () => job.cancel(),
    };
    active.current = job;
    try {
      context = new AudioContext();
      void context.resume().catch(() => {});
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      if (abort.signal.aborted || document.hidden || !document.hasFocus()) {
        release();
        job.cancel();
        return;
      }
      const rate = context.sampleRate;
      const samples = new Float32Array(rate * maxSeconds);
      let used = 0;
      recorder = context.createScriptProcessor(1024, 1, 1);
      context.createMediaStreamSource(stream).connect(recorder);
      recorder.connect(context.destination);
      job.stop = () => {
        job.stop = () => {};
        release();
        setPhase('transcribing');
        void (async () => {
          try {
            const audio = await encodeWav(samples.subarray(0, used), rate);
            if (abort.signal.aborted || observedDeletionWatermark() !== watermark) {
              job.cancel();
              return;
            }
            const result = await api<{ text: string }>('/speech/transcribe', {
              method: 'POST',
              body: { audio, mimeType: 'audio/wav', retainAudio: false, purpose: 'turn_only' },
              signal: abort.signal,
            });
            if (observedDeletionWatermark() === watermark) finish(result.text);
          } catch (error) {
            finish(undefined, error instanceof Error ? error.message : '暂时无法转写录音。');
          }
        })();
      };
      recorder.onaudioprocess = ({ inputBuffer }) => {
        const input = inputBuffer.getChannelData(0).subarray(0, samples.length - used);
        samples.set(input, used);
        used += input.length;
        if (used === samples.length) job.stop();
      };
      deadline = setTimeout(() => job.stop(), maxSeconds * 1000);
      setPhase('listening');
    } catch {
      finish(undefined, '无法开始口述，请检查麦克风权限或继续打字。');
    }
  }

  return (
    <>
      {draft !== undefined && (
        <div>
          <label>
            口述转写草稿，确认或修改后填入
            <textarea rows={2} maxLength={4000} value={draft} onChange={e => setDraft(e.target.value)} />
          </label>
          <button
            type="button"
            className="tonal-button"
            disabled={disabled || !draft.trim()}
            onClick={() => {
              append(draft.trim());
              setDraft(undefined);
            }}
          >
            确认填入
          </button>
          <button type="button" className="text-button" onClick={() => setDraft(undefined)}>
            丢弃
          </button>
        </div>
      )}
      {notice && (
        <div role="status">
          <small>{notice}</small>
        </div>
      )}
      <div className="companion-composer-bar">
        <button
          type="button"
          className="companion-icon-button companion-icon-button--mic"
          data-listening={listening || undefined}
          aria-pressed={listening}
          aria-label={label}
          title={canRecord ? '按住口述，松开后提交给转写服务' : '当前浏览器无法录音，可用系统听写。'}
          disabled={disabled || draft !== undefined || !canRecord || phase === 'transcribing'}
          onPointerDown={e => {
            if (e.button === 0) {
              e.currentTarget.setPointerCapture(e.pointerId);
              void start();
            }
          }}
          onPointerUp={() => active.current?.stop()}
          onPointerCancel={() => active.current?.cancel()}
          onLostPointerCapture={() => {
            if (phase === 'starting' || phase === 'listening') active.current?.stop();
          }}
          onKeyDown={e => {
            if (e.key === ' ' || e.key === 'Enter') {
              e.preventDefault();
              if (!e.repeat) void start();
            }
          }}
          onKeyUp={e => {
            if (e.key === ' ' || e.key === 'Enter') {
              e.preventDefault();
              active.current?.stop();
            }
          }}
          onClick={e => {
            if (e.detail === 0) {
              if (active.current) active.current.stop();
              else void start();
            }
          }}
        >
          {listening ? <span className="companion-recording-dot" /> : <Icon name="mic" />}
        </button>
        {send}
      </div>
    </>
  );
}

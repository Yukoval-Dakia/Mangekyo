import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';
import { observedDeletionWatermark, subscribeDeletionWatermark } from '../deletion-watermark';
import { CarePauseContext } from '../shell/care-pause';
import { Icon } from '../icons';
import { Button } from '../ui';
import { cloudAudioPlayer } from './cloud-tts';
export { ReadAloud as SpeechReadAloudButton } from '../classroom-voice';

type Recording = { cancel(message?: string): void; stop(): void };
type VoiceDraft = { readonly audioRef: string; readonly watermark: string };
type VoiceSourceControls = {
  transcribe(audio: string, watermark: string, signal: AbortSignal): Promise<{ transcript: string; audioRef: string }>;
  confirm(draft: VoiceDraft, transcript: string): Promise<boolean>;
};

export const SPEECH_TARGET_RATE = 16_000;
export const SPEECH_CHUNK_SECONDS = 15;
export const SPEECH_MAX_SECONDS = 60;
const CARE_PAUSE_NOTICE = '照护暂停期间可继续打字。';

export function formatSpeechTimer(elapsedSec: number, maxSec = SPEECH_MAX_SECONDS): string {
  const fmt = (sec: number) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  return `${fmt(Math.max(0, Math.min(maxSec, Math.floor(elapsedSec))))} / ${fmt(maxSec)}`;
}

export function stitchTranscriptChunks(chunks: readonly string[]): string {
  let out = '';
  for (const raw of chunks) {
    const piece = raw.trim();
    if (!piece) continue;
    const sep = out && /[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(piece) ? ' ' : '';
    out += sep + piece;
  }
  return out.slice(0, 4000);
}

function bytesToBase64(bytes: ArrayBuffer): Promise<string> {
  if (typeof FileReader !== 'undefined') {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error);
      reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
      reader.readAsDataURL(new Blob([bytes], { type: 'audio/wav' }));
    });
  }
  const view = new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < view.length; i += 0x8000) binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
  return Promise.resolve(btoa(binary));
}

export function encodeWav(samples: Float32Array, rate: number, limitSeconds = SPEECH_CHUNK_SECONDS): Promise<string> {
  const step = rate / SPEECH_TARGET_RATE;
  const length = Math.min(SPEECH_TARGET_RATE * limitSeconds, Math.floor(samples.length / step));
  if (!length) return Promise.reject(new Error('没有录到语音，请点击麦克风开始口述。'));
  const bytes = new ArrayBuffer(44 + length * 2);
  const view = new DataView(bytes);
  view.setUint32(0, 0x52494646); // RIFF
  view.setUint32(4, bytes.byteLength - 8, true);
  view.setUint32(8, 0x57415645); // WAVE
  view.setUint32(12, 0x666d7420); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SPEECH_TARGET_RATE, true);
  view.setUint32(28, SPEECH_TARGET_RATE * 2, true);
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
  return bytesToBase64(bytes);
}

export async function isCarePauseActive(signal?: AbortSignal): Promise<boolean> {
  try {
    const res = await api<{ pause: { active: boolean } }>('/care/support', { cache: 'no-store', ...(signal ? { signal } : {}) });
    return res.pause?.active === true;
  } catch {
    return false;
  }
}

export async function transcribeWavChunk(
  samples: Float32Array,
  rate: number,
  options: {
    readonly chunkIndex: number; readonly signal: AbortSignal; readonly watermark: string;
    readonly checkCarePause?: (signal: AbortSignal) => Promise<boolean>;
    readonly postTranscribe?: (body: Record<string, unknown>, signal: AbortSignal) => Promise<{ text: string }>;
  },
): Promise<string> {
  const stale = () => options.signal.aborted || observedDeletionWatermark() !== options.watermark;
  if (stale()) return '';
  const checkPause = options.checkCarePause ?? isCarePauseActive;
  if (await checkPause(options.signal)) throw new Error(CARE_PAUSE_NOTICE);
  const audio = await encodeWav(samples, rate, SPEECH_CHUNK_SECONDS);
  if (stale()) return '';
  const post = options.postTranscribe ?? ((body, signal) => api<{ text: string }>('/speech/transcribe', { method: 'POST', body, signal }));
  const result = await post({
    audio, mimeType: 'audio/wav', retainAudio: false, purpose: 'turn_only',
    chunkIndex: options.chunkIndex, maxDurationSeconds: SPEECH_MAX_SECONDS,
  }, options.signal);
  if (stale()) return '';
  if (await checkPause(options.signal)) throw new Error(CARE_PAUSE_NOTICE);
  return result.text?.trim() ?? '';
}

export type SpeechDictationProps = {
  leading?: ReactNode;
  disabled?: boolean | undefined; send?: ReactNode | undefined;
  compact?: boolean | undefined; variant?: 'composer' | 'inline' | undefined;
} & ({ append(text: string): void; source?: never } | { source: VoiceSourceControls; append?: never });

export function SpeechDictationButton({
  append, disabled = false, leading, send, compact = false, variant = 'composer', source,
}: SpeechDictationProps) {
  const canRecord = typeof AudioContext !== 'undefined' && typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);
  const active = useRef<Recording | null>(null);
  const [phase, setPhase] = useState<'idle' | 'starting' | 'listening' | 'transcribing'>('idle');
  const [elapsedSec, setElapsedSec] = useState(0);
  const [livePreview, setLivePreview] = useState('');
  const [notice, setNotice] = useState('');
  const [draft, setDraft] = useState<string>();
  const [voiceDraft, setVoiceDraft] = useState<VoiceDraft>();
  const [sourcePaused, setPaused] = useState(false);
  const paused = useContext(CarePauseContext).active || sourcePaused;
  const pointer = useRef<number | null>(null);
  const listening = phase === 'listening';
  const timerText = formatSpeechTimer(elapsedSec, SPEECH_MAX_SECONDS);
  const label = listening ? `停止口述 ${timerText}` : phase === 'starting' ? '等待麦克风' : phase === 'transcribing'
    ? `转写中 ${timerText}` : source ? '说一段' : compact ? '口述' : '开始口述（最长 60 秒）';

  useEffect(() => { if (disabled || paused) active.current?.cancel(); }, [disabled, paused]);
  const sourceMode = Boolean(source);
  useEffect(() => {
    if (!sourceMode || !canRecord) return;
    const controller = new AbortController();
    const refresh = async () => {
      const paused = await isCarePauseActive(controller.signal);
      if (!controller.signal.aborted) setPaused(paused);
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 15_000);
    window.addEventListener('mangekyo:care-pause-changed', refresh);
    return () => {
      controller.abort();
      clearInterval(timer);
      window.removeEventListener('mangekyo:care-pause-changed', refresh);
    };
  }, [sourceMode, canRecord]);
  useEffect(() => {
    const cancel = () => active.current?.cancel();
    const hide = () => { if (document.hidden) cancel(); };
    let generation = observedDeletionWatermark();
    const unsubscribe = subscribeDeletionWatermark(() => {
      const current = observedDeletionWatermark();
      if (current !== generation) {
        cancel();
        if (sourceMode) {
          setDraft(undefined);
          setVoiceDraft(undefined);
        }
      }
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
  }, [sourceMode]);

  async function start() {
    if (disabled || paused || !canRecord || active.current || document.hidden || !document.hasFocus()) return;
    cloudAudioPlayer.stop();
    setNotice('');
    setLivePreview('');
    setElapsedSec(0);
    setPhase('starting');
    const abort = new AbortController();
    const watermark = observedDeletionWatermark();
    let stream: MediaStream | undefined;
    let context: AudioContext | undefined;
    let recorder: ScriptProcessorNode | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let tickTimer: ReturnType<typeof setInterval> | undefined;
    let checkingCare = false;
    const transcripts: string[] = [];
    let chunkIndex = 0;
    let chunkError: string | undefined;
    let flushChain = Promise.resolve();
    let completedVoice: VoiceDraft | undefined;

    const releaseAudio = () => {
      clearTimeout(deadline);
      clearInterval(tickTimer);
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
      releaseAudio();
      clearInterval(careTimer);
      if (active.current !== job) return;
      active.current = null;
      setPhase('idle');
      setLivePreview('');
      if (text?.trim()) {
        setVoiceDraft(completedVoice);
        setDraft(text.trim().slice(0, 4000));
      }
      else if (error) setNotice(error);
      else if (!abort.signal.aborted) setNotice('没有识别到文字，可继续打字。');
    }
    const job: Recording = {
      cancel: (message?: string) => {
        abort.abort();
        if (active.current === job) setDraft(undefined);
        finish(undefined, message);
      },
      stop: () => job.cancel(),
    };
    active.current = job;
    const careTimer = setInterval(async () => {
      if (checkingCare || abort.signal.aborted) return;
      checkingCare = true;
      try {
        if (await isCarePauseActive(abort.signal)) {
          if (source) setPaused(true);
          job.cancel(CARE_PAUSE_NOTICE);
        }
      }
      finally { checkingCare = false; }
    }, 1000);

    try {
      if (await isCarePauseActive(abort.signal)) {
        if (source) setPaused(true);
        return job.cancel(CARE_PAUSE_NOTICE);
      }
      if (abort.signal.aborted) return;
      context = new AudioContext();
      void context.resume().catch(() => {});
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      if (abort.signal.aborted || document.hidden || !document.hasFocus()) return job.cancel();
      const rate = context.sampleRate;
      const chunkCapacity = Math.max(1, Math.round(rate * (source ? SPEECH_MAX_SECONDS : SPEECH_CHUNK_SECONDS)));
      const maxTotalSamples = Math.round(rate * SPEECH_MAX_SECONDS);
      let buffer = new Float32Array(chunkCapacity);
      let [used, totalSamples] = [0, 0];
      const startedAt = Date.now();
      const enqueueChunk = (pcm: Float32Array) => {
        if (!pcm.length || abort.signal.aborted) return;
        const idx = chunkIndex++;
        flushChain = flushChain.then(async () => {
          if (abort.signal.aborted || observedDeletionWatermark() !== watermark) return;
          try {
            if (source) {
              const audio = await encodeWav(pcm, rate, SPEECH_MAX_SECONDS);
              if (abort.signal.aborted || observedDeletionWatermark() !== watermark) return;
              const result = await source.transcribe(audio, watermark, abort.signal);
              completedVoice = { audioRef: result.audioRef, watermark };
              transcripts.push(result.transcript);
              return;
            }
            const text = await transcribeWavChunk(pcm, rate, { chunkIndex: idx, signal: abort.signal, watermark });
            if (text && !abort.signal.aborted && observedDeletionWatermark() === watermark) {
              transcripts.push(text);
              setLivePreview(stitchTranscriptChunks(transcripts));
            }
          } catch (error) {
            const msg = error instanceof Error ? error.message : '暂时无法转写录音。';
            if (msg === CARE_PAUSE_NOTICE) {
              if (source) setPaused(true);
              job.cancel(CARE_PAUSE_NOTICE);
            }
            else if (!chunkError) chunkError = msg;
          }
        });
      };
      recorder = context.createScriptProcessor(1024, 1, 1);
      context.createMediaStreamSource(stream).connect(recorder);
      recorder.connect(context.destination);
      job.stop = () => {
        job.stop = () => {};
        releaseAudio();
        setPhase('transcribing');
        if (used > 0) { enqueueChunk(buffer.slice(0, used)); used = 0; }
        void flushChain.then(() => {
          if (abort.signal.aborted || observedDeletionWatermark() !== watermark) return;
          const stitched = stitchTranscriptChunks(transcripts);
          finish(stitched || undefined, stitched ? undefined : chunkError);
        });
      };
      recorder.onaudioprocess = ({ inputBuffer }) => {
        if (abort.signal.aborted) return;
        let offset = 0;
        const incoming = inputBuffer.getChannelData(0);
        while (offset < incoming.length && totalSamples < maxTotalSamples) {
          const take = Math.min(incoming.length - offset, chunkCapacity - used, maxTotalSamples - totalSamples);
          buffer.set(incoming.subarray(offset, offset + take), used);
          used += take;
          offset += take;
          totalSamples += take;
          if (used === chunkCapacity) {
            enqueueChunk(buffer);
            buffer = new Float32Array(chunkCapacity);
            used = 0;
          }
        }
        if (totalSamples >= maxTotalSamples) job.stop();
      };
      tickTimer = setInterval(() => setElapsedSec(Math.min(SPEECH_MAX_SECONDS, Math.floor((Date.now() - startedAt) / 1000))), 250);
      deadline = setTimeout(() => job.stop(), SPEECH_MAX_SECONDS * 1000);
      setPhase('listening');
    } catch {
      finish(undefined, '无法开始口述，请检查麦克风权限或继续打字。');
    }
  }

  const toggleRecording = () => (active.current ? active.current.stop() : void start());
  const busy = disabled || paused || draft !== undefined || !canRecord || phase === 'starting' || phase === 'transcribing';
  function discardDraft() {
    setDraft(undefined);
    setVoiceDraft(undefined);
  }
  async function confirmDraft() {
    if (!draft?.trim()) return;
    if (source) {
      if (voiceDraft && await source.confirm(voiceDraft, draft.trim())) discardDraft();
    } else {
      append?.(draft.trim());
      discardDraft();
    }
  }
  const draftPanel = draft !== undefined && (
    <div className={source ? 'm3-capture-voice-draft' : undefined}>
      <label>
        {source ? '口述转写草稿' : '口述转写草稿，确认或修改后填入'}
        <textarea rows={2} maxLength={4000} value={draft} disabled={disabled} onChange={e => setDraft(e.target.value)} />
      </label>
      <Button variant={source ? 'filled' : 'tonal'} disabled={disabled || !draft.trim()} onClick={() => void confirmDraft()}>
        {source ? '就这样收下' : '确认填入'}
      </Button>
      <button type="button" className="text-button" disabled={disabled} onClick={discardDraft}>丢弃</button>
    </div>
  );
  const statusBlock = (
    <>
      {livePreview && draft === undefined && <div role="status" className="cl-voice-note"><small>实时转写：{livePreview}</small></div>}
      {notice && <div role="status" className="cl-voice-note"><small>{notice}</small></div>}
    </>
  );

  if (source) {
    return (
      <div className="m3-capture-voice">
        <button
          type="button" className="m3-chip m3-chip--interactive" aria-pressed={listening}
          disabled={disabled || paused || draft !== undefined || !canRecord} aria-disabled={busy || undefined}
          title={canRecord ? '按住说话，松手后云端转写。也可以用键盘开始和停止。' : '当前浏览器无法录音。'}
          onPointerDown={event => {
            if (busy || event.button !== 0 || !event.isPrimary) return;
            pointer.current = event.pointerId;
            event.currentTarget.setPointerCapture?.(event.pointerId);
            if (!listening) void start();
          }}
          onPointerUp={event => {
            if (pointer.current !== event.pointerId) return;
            pointer.current = null;
            active.current?.stop();
          }}
          onPointerCancel={() => { pointer.current = null; active.current?.cancel(); }}
          onClick={event => { if (event.detail === 0 && !busy) toggleRecording(); }}
        >{label}</button>
        {paused ? <small role="status">{CARE_PAUSE_NOTICE}</small> : statusBlock}
        {draftPanel}
      </div>
    );
  }
  if (variant === 'inline') {
    return (
      <div className="cl-dictation">
        <Button
          variant={listening ? 'danger' : compact ? 'text' : 'tonal'} size="sm" disabled={busy} aria-pressed={listening}
          title={canRecord ? '点击开始或停止云端口述（最长 60 秒），转写后可编辑确认' : '当前浏览器无法录音，可用系统听写。'}
          icon={listening ? <span className="cl-rec-dot" aria-hidden="true" /> : <Icon name="mic" />} onClick={toggleRecording}
        >{label}</Button>
        {!compact && !canRecord && <small className="cl-voice-note">当前浏览器不支持录音，可用系统听写。</small>}
        {statusBlock}
        {draftPanel}
      </div>
    );
  }
  return (
    <>
      {draftPanel}
      {statusBlock}
      <div className="companion-composer-bar">
        {leading}
        <button
          type="button" className="companion-icon-button companion-icon-button--mic" data-listening={listening || undefined}
          aria-pressed={listening} aria-label={label} disabled={busy} onClick={toggleRecording}
          title={canRecord ? '点击开始/停止口述（最长 60 秒），分段转写为可编辑草稿' : '当前浏览器无法录音，可用系统听写。'}
        >{listening ? <span className="companion-recording-dot" /> : <Icon name="mic" />}</button>
        {(listening || phase === 'transcribing') && <small className="cl-voice-note" role="status">{timerText}</small>}
        {send}
      </div>
    </>
  );
}

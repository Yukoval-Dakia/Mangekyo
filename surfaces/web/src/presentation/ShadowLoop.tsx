import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  decodeAudio, fetchShadowObservations, openRecorder, playBuffer, recordingMimeType,
  saveShadowObservation, stopStream, type ShadowObservationView, type ShadowRating,
} from './shadow-loop';
import { useLocalSpeech } from '../shared/local-speech';
import './shadow-loop.css';

const MIC_DENIED = '麦克风未获授权，仍可点「听原句」；开启权限后可重试跟读。';
const MIC_MISSING = '未检测到麦克风，仍可点「听原句」。';
const MIC_ERRORS: Readonly<Record<string, string>> = {
  NotAllowedError: MIC_DENIED, SecurityError: MIC_DENIED, NotFoundError: MIC_MISSING,
  DevicesNotFoundError: MIC_MISSING, NotSupportedError: '当前浏览器不支持录音，仍可点「听原句」。',
};
const PLAYING_STATUS = { demo: '正在播放原句…', mine: '正在回听你的录音…', alternate: '连播对比：先原句，再你的录音。' } as const;
const SOURCE_STATUS = {
  loading: '正在准备云端语音，你也可以先跟读一遍。', unavailable: '云端语音暂不可用或未配置，仍可默读、跟读并回听自己。',
  'cloud-tts': '使用云端语音示范。', artifact: '',
} as const;

type LoopState = {
  demoReady: boolean; takeSeconds: number | null; recording: boolean; playing: 'demo' | 'mine' | 'alternate' | null;
  error: string; note: string; noteOpen: boolean; observations: readonly ShadowObservationView[]; saving: boolean;
  ratedTake: ShadowRating | null; difference: string;
};

const INITIAL: LoopState = {
  demoReady: false, takeSeconds: null, recording: false, playing: null,
  error: '', note: '', noteOpen: false, observations: [], saving: false, ratedTake: null, difference: '',
};

export function ShadowLoop({ sessionId, mountId, nodeId, assetId, label, lang, resolve }: {
  readonly sessionId?: string | undefined; readonly mountId: string; readonly nodeId: string;
  readonly assetId?: string | undefined; readonly label: string; readonly lang?: string | undefined;
  readonly resolve?: ((assetId: string) => Blob | null | Promise<Blob | null>) | undefined;
}) {
  const ctx = useRef<AudioContext | null>(null);
  const stopPlaying = useRef<(() => void) | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<{ stop(): void } | null>(null);
  const gapTimer = useRef<number | null>(null);
  const gen = useRef(0);
  const playGen = useRef(0);
  const resolveRef = useRef(resolve);
  resolveRef.current = resolve;
  const demoBuf = useRef<AudioBuffer | null>(null);
  const mineBuf = useRef<AudioBuffer | null>(null);
  const loopRef = useRef<HTMLDivElement>(null);
  const loopId = `shadow-${mountId}-${encodeURIComponent(nodeId)}`;

  const [state, setState] = useState<LoopState>(INITIAL);
  const patch = useCallback((p: Partial<LoopState>) => setState(prev => ({ ...prev, ...p })), []);
  const audioContext = useCallback(() => (ctx.current ??= new AudioContext()), []);
  const speech = useLocalSpeech(label, lang ?? null);
  const stopSpeech = speech.stop;

  const halt = useCallback(() => {
    if (gapTimer.current !== null) {
      clearTimeout(gapTimer.current);
      gapTimer.current = null;
    }
    playGen.current += 1;
    stopPlaying.current?.();
    stopPlaying.current = null;
    stopSpeech();
    patch({ playing: null });
  }, [stopSpeech, patch]);

  const releaseRecorder = useCallback(() => {
    recorderRef.current?.stop();
    recorderRef.current = null;
    stopStream(streamRef.current);
    streamRef.current = null;
  }, []);

  useEffect(() => {
    let active = true;
    setState(INITIAL);
    if (assetId) {
      Promise.resolve().then(() => (active ? resolveRef.current?.(assetId) : null))
        .then(blob => (blob instanceof Blob ? decodeAudio(audioContext(), blob) : null))
        .then(buf => { if (active && buf) { demoBuf.current = buf; patch({ demoReady: true }); } }).catch(() => {});
    }
    if (sessionId) {
      const opGen = gen.current;
      fetchShadowObservations(mountId)
        .then(list => {
          if (!active || opGen !== gen.current) return;
          const item = list.find(observation => observation.nodeId === nodeId);
          if (item) setState(cur => cur.observations[0] ? cur : { ...cur, observations: [item] });
        }).catch(() => {});
    }
    return () => {
      gen.current += 1;
      active = false;
      halt();
      releaseRecorder();
      demoBuf.current = null;
      mineBuf.current = null;
      void ctx.current?.close().catch(() => {});
      ctx.current = null;
    };
  }, [assetId, mountId, nodeId, label, sessionId, audioContext, halt, releaseRecorder, patch]);

  useEffect(() => {
    if (location.hash === `#${loopId}`) loopRef.current?.scrollIntoView?.({ block: 'center' });
  }, [loopId]);

  useEffect(() => {
    const release = () => { halt(); releaseRecorder(); };
    const onVis = () => { if (document.hidden) release(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pagehide', release);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pagehide', release);
    };
  }, [halt, releaseRecorder]);

  const demoSource: 'artifact' | 'cloud-tts' | 'loading' | 'unavailable' =
    state.demoReady ? 'artifact' : speech.status === 'ready' ? 'cloud-tts' : speech.status;

  const playAudio = (buffer: AudioBuffer, single: boolean, onEnded?: () => void) => {
    const curGen = playGen.current;
    stopPlaying.current = playBuffer(audioContext(), buffer, () => {
      stopPlaying.current = null;
      if (curGen !== playGen.current) return;
      if (single) patch({ playing: null });
      onEnded?.();
    });
  };

  const playDemo = (mode: 'demo' | 'alternate', onEnded?: () => void) => {
    if (demoBuf.current) return playAudio(demoBuf.current, mode === 'demo', onEnded);
    const curGen = playGen.current;
    const started = speech.speak(completed => {
      if (curGen !== playGen.current) return;
      if (mode === 'demo' || !completed) patch({ playing: null });
      if (completed) onEnded?.();
    });
    if (!started) patch({ playing: null });
  };

  const startPlaying = (which: 'demo' | 'mine') => {
    if (state.playing === which) return halt();
    halt();
    patch({ playing: which });
    if (which === 'demo') playDemo('demo');
    else if (mineBuf.current) playAudio(mineBuf.current, true);
    else patch({ playing: null });
  };

  const alternate = () => {
    if (state.playing === 'alternate') return halt();
    if (state.takeSeconds === null || (demoSource !== 'artifact' && demoSource !== 'cloud-tts')) return;
    halt();
    void audioContext()
      .resume()
      .catch(() => {});
    patch({ playing: 'alternate' });
    const baseGen = playGen.current;
    playDemo('alternate', () => {
      if (baseGen !== playGen.current) return;
      gapTimer.current = window.setTimeout(() => {
        gapTimer.current = null;
        if (baseGen !== playGen.current) return;
        if (!mineBuf.current) return patch({ playing: null });
        playAudio(mineBuf.current, false, () => {
          if (baseGen === playGen.current) patch({ playing: null });
        });
      }, 250);
    });
  };

  const canRecord = useMemo(
    () => typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia) && recordingMimeType() !== null,
    [],
  );

  const record = async () => {
    if (state.recording) return recorderRef.current?.stop();
    if (!canRecord) return patch({ error: '当前浏览器不支持录音，仍可点「听原句」。' });
    halt();
    patch({ recording: true, error: '' });
    const takeGen = gen.current;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (takeGen !== gen.current) {
        stopStream(stream);
        return;
      }
      streamRef.current = stream;
      recorderRef.current = openRecorder(stream, recordingMimeType() ?? '', (blob, failed) => {
        stopStream(streamRef.current);
        streamRef.current = null;
        recorderRef.current = null;
        if (takeGen !== gen.current) return;
        if (failed || !blob.size) return patch({ recording: false, error: '没有录到声音，请检查麦克风权限后再试。' });
        void decodeAudio(audioContext(), blob).then(buf => {
          if (takeGen !== gen.current) return;
          if (!buf) return patch({ recording: false, error: '这段录音无法回放，请再试一次。' });
          mineBuf.current = buf;
          patch({ recording: false, takeSeconds: buf.duration, ratedTake: null, difference: '' });
        });
      });
    } catch (err) {
      if (takeGen !== gen.current) return;
      releaseRecorder();
      const name = err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : '';
      patch({ recording: false, error: MIC_ERRORS[name] ?? '没有录到声音，请检查麦克风权限后再试。' });
    }
  };

  const save = async (rating?: ShadowRating) => {
    const note = state.note.trim();
    if (state.saving || !sessionId || (rating ? state.ratedTake !== null : !note)) return;
    patch({ saving: true, error: '' });
    const opGen = gen.current;
    try {
      const res = await saveShadowObservation({ mountId, nodeId, ...(rating ? { rating } : { note }) });
      if (opGen !== gen.current) return;
      setState(cur => ({
        ...cur,
        saving: false,
        note: rating ? cur.note : '',
        observations: res.observation ? [res.observation] : cur.observations,
        ...(rating && res.observation ? {
          ratedTake: rating, difference: rating === 'needs_work' ? res.difference?.trim() ?? '' : '',
        } : {}),
      }));
    } catch (err) {
      if (opGen === gen.current) patch({ saving: false, error: err instanceof Error ? err.message : '观察没有保存，请重试。' });
    }
  };

  const hasTake = state.takeSeconds !== null;
  const statusId = `sl-status-${nodeId}`;
  const canDemo = demoSource === 'artifact' || demoSource === 'cloud-tts';
  const statusText = state.playing ? PLAYING_STATUS[state.playing]
    : state.recording ? '正在录音，说完点「停止录音」（最长 20 秒）。' : SOURCE_STATUS[demoSource];
  const sourceTag = demoSource === 'artifact' ? '示范音' : demoSource === 'cloud-tts' ? '云端语音示范' : null;
  const savedNote = state.observations[0]?.note;
  const noteVisible = hasTake || Boolean(savedNote) || state.noteOpen;

  return (
    <div
      ref={loopRef} id={loopId} className="sl-loop" data-mount={mountId} data-node={nodeId}
      {...(sessionId ? { 'data-session': sessionId } : {})}
      data-demo-source={demoSource} data-playing={state.playing ?? 'none'} data-take={hasTake}
    >
      <p className="sl-title">
        <span className="sl-heading">跟读一句</span>
        {sourceTag && <span className="sl-source">{sourceTag}</span>}
        <span className="sl-sentence">「{label}」</span>
      </p>
      <div className="sl-lanes">
        <button
          type="button" className="sl-action"
          disabled={state.recording || !canDemo || state.playing === 'mine' || state.playing === 'alternate'}
          {...(demoSource === 'unavailable' ? { 'aria-describedby': statusId } : {})} onClick={() => startPlaying('demo')}
        >
          {state.playing === 'demo' ? '停止' : demoSource === 'loading' ? '加载云端语音…' : '听原句'}
        </button>
        <button type="button" className="sl-action sl-action-record"
          disabled={state.saving || (!canRecord && !state.recording)} onClick={() => void record()}>
          {state.recording ? '停止录音' : hasTake ? '重录一遍' : '跟读一遍'}
        </button>
        {hasTake && (
          <>
            <button
              type="button" className="sl-action" disabled={state.recording || state.playing === 'demo' || state.playing === 'alternate'}
              onClick={() => startPlaying('mine')}
            >
              {state.playing === 'mine' ? '停止' : `听自己 · ${state.takeSeconds!.toFixed(1)}秒`}
            </button>
            {canDemo && (
              <button
                type="button" className="sl-action sl-action-alt"
                disabled={state.recording || state.playing === 'demo' || state.playing === 'mine'} onClick={alternate}
              >
                {state.playing === 'alternate' ? '停止' : '连播对比'}
              </button>
            )}
            {sessionId && (
              <div className="sl-self-assessment" role="group" aria-label="跟读自评">
                <button type="button" className="sl-action" aria-pressed={state.ratedTake === 'correct'}
                  disabled={state.saving || state.recording || state.ratedTake !== null} onClick={() => void save('correct')}>
                  这句我读对了
                </button>
                <button type="button" className="sl-action" aria-pressed={state.ratedTake === 'needs_work'}
                  disabled={state.saving || state.recording || state.ratedTake !== null} onClick={() => void save('needs_work')}>
                  还差口气
                </button>
              </div>
            )}
          </>
        )}
      </div>
      <p className="sl-status" id={statusId} role="status">{statusText}<span className="sl-privacy">录音仅留在本页内存，不上传</span></p>
      {state.error && <p className="sl-error" role="alert">{state.error}</p>}
      {state.difference && <p className="sl-status" role="status">{state.difference}</p>}
      {sessionId && noteVisible && (
        <div className="sl-note">
          <label className="sl-note-label" htmlFor={`sl-note-${nodeId}`}>记一句下次要调整的地方</label>
          <div className="sl-note-row">
            <input
              id={`sl-note-${nodeId}`} className="sl-note-input" maxLength={240} value={state.note}
              placeholder="例如：重音落在第二个音节，句尾不要拖" onChange={e => patch({ note: e.target.value })}
            />
            <button type="button" className="sl-action sl-action-save" disabled={!state.note.trim() || state.saving} onClick={() => void save()}>
              {state.saving ? '保存中…' : '保存'}
            </button>
          </div>
        </div>
      )}
      {sessionId && !noteVisible && (
        <button type="button" className="text-button" onClick={() => patch({ noteOpen: true })}>+ 记一句调整点</button>
      )}
      {savedNote && (
        <ul className="sl-observations" aria-label="已保存的跟读观察">
          <li><span>{savedNote}</span></li>
        </ul>
      )}
    </div>
  );
}

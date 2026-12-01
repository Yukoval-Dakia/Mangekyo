import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  decodeAudio, fetchShadowObservations, openRecorder, playBuffer, recordingMimeType, saveShadowObservation, stopStream,
  type ShadowObservationView,
} from './shadow-loop';
import { useLocalSpeech } from '../shared/local-speech';
import './shadow-loop.css';

/**
 * 一句话跟读回听：示范音来自作品挂载引用的资产或本机合成音；本人录音只留在本页内存，不上传。
 * 只在点「跟读一遍」时才申请麦克风；每次录完立刻释放轨道，卸载与离页时停止播放并释放全部资源。
 */
export function ShadowLoop({ sessionId, mountId, nodeId, assetId, label, lang, resolve }: {
  readonly sessionId?: string | undefined;
  readonly mountId: string;
  readonly nodeId: string;
  readonly assetId?: string | undefined;
  readonly label: string;
  readonly lang?: string | undefined;
  readonly resolve?: ((assetId: string) => Blob | null | Promise<Blob | null>) | undefined;
}) {
  const context = useRef<AudioContext | null>(null);
  const stopPlaying = useRef<(() => void) | null>(null);
  const activeStream = useRef<MediaStream | null>(null);
  const activeRecorder = useRef<{ stop(): void } | null>(null);
  const alternateGapTimer = useRef<number | null>(null);
  const generation = useRef(0);
  const playGeneration = useRef(0);
  const resolveRef = useRef(resolve);
  resolveRef.current = resolve;
  const demoBuffer = useRef<AudioBuffer | null>(null);
  const mineBuffer = useRef<AudioBuffer | null>(null);
  const [demoReady, setDemoReady] = useState(false);
  const [hasTake, setHasTake] = useState(false);
  const [takeSeconds, setTakeSeconds] = useState(0);
  const [recording, setRecording] = useState(false);
  const [playing, setPlaying] = useState<'demo' | 'mine' | 'alternate' | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [noteOpen, setNoteOpen] = useState(false);
  const [observations, setObservations] = useState<readonly ShadowObservationView[]>([]);
  const [saving, setSaving] = useState(false);

  const audioContext = useCallback(() => {
    context.current ??= new AudioContext();
    return context.current;
  }, []);
  const speech = useLocalSpeech(label, lang ?? null);
  const stopSpeech = speech.stop;

  const halt = useCallback(() => {
    if (alternateGapTimer.current !== null) {
      clearTimeout(alternateGapTimer.current);
      alternateGapTimer.current = null;
    }
    playGeneration.current += 1;
    stopPlaying.current?.();
    stopPlaying.current = null;
    stopSpeech();
    setPlaying(null);
  }, [stopSpeech]);

  useEffect(() => {
    let active = true;
    setDemoReady(false);
    setHasTake(false);
    setRecording(false);
    setError('');
    setTakeSeconds(0);
    setObservations([]);
    setPlaying(null);
    setSaving(false);
    setNote('');
    if (assetId) {
      Promise.resolve().then(() => (active ? resolveRef.current?.(assetId) : null))
        .then(blob => (blob instanceof Blob ? decodeAudio(audioContext(), blob) : null))
        .then(buffer => {
          if (active && buffer) {
            demoBuffer.current = buffer;
            setDemoReady(true);
          }
        })
        .catch(() => {});
    }
    if (sessionId) {
      const opGen = generation.current;
      fetchShadowObservations(mountId)
        .then(list => { if (active && opGen === generation.current) setObservations(list); })
        .catch(() => {});
    }
    return () => {
      generation.current += 1;
      active = false;
      halt();
      activeRecorder.current?.stop();
      activeRecorder.current = null;
      stopStream(activeStream.current);
      activeStream.current = null;
      if (alternateGapTimer.current !== null) {
        clearTimeout(alternateGapTimer.current);
        alternateGapTimer.current = null;
      }
      demoBuffer.current = null;
      mineBuffer.current = null;
      void context.current?.close().catch(() => {});
      context.current = null;
    };
  // resolve is read through a ref: an unstable resolver identity from a parent re-render
  // must not tear down an in-progress recording; only a real asset/mount change resets this effect.
  }, [assetId, mountId, nodeId, label, sessionId, audioContext, halt]);

  useEffect(() => {
    function release() {
      halt();
      activeRecorder.current?.stop();
      activeRecorder.current = null;
      stopStream(activeStream.current);
      activeStream.current = null;
    }
    function onVisibility() { if (document.hidden) release(); }
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', release);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', release);
    };
  }, [halt]);

  const demoSource: 'artifact' | 'local-tts' | 'loading' | 'unavailable' = demoReady
    ? 'artifact'
    : speech.status === 'ready'
      ? 'local-tts'
      : speech.status;

  const playDemo = (mode: 'demo' | 'alternate', onEnded?: () => void) => {
    if (demoBuffer.current) {
      const playGen = playGeneration.current;
      stopPlaying.current = playBuffer(audioContext(), demoBuffer.current, () => {
        stopPlaying.current = null;
        if (playGen !== playGeneration.current) return;
        if (mode === 'demo') setPlaying(null);
        onEnded?.();
      });
      return;
    }
    const playGen = playGeneration.current;
    const started = speech.speak(completed => {
      if (playGen !== playGeneration.current) return;
      if (mode === 'demo' || !completed) setPlaying(null);
      if (completed) onEnded?.();
    });
    if (!started) setPlaying(null);
  };

  const playMine = (mode: 'mine' | 'alternate', onEnded?: () => void) => {
    const buffer = mineBuffer.current;
    if (!buffer) { setPlaying(null); return; }
    const playGen = playGeneration.current;
    stopPlaying.current = playBuffer(audioContext(), buffer, () => {
      stopPlaying.current = null;
      if (playGen !== playGeneration.current) return;
      if (mode === 'mine') setPlaying(null);
      onEnded?.();
    });
  };

  const startPlaying = (which: 'demo' | 'mine') => {
    if (playing === which) {
      halt();
      return;
    }
    halt();
    setPlaying(which);
    if (which === 'demo') playDemo('demo');
    else playMine('mine');
  };

  const alternate = () => {
    if (playing === 'alternate') {
      halt();
      return;
    }
    if (!hasTake || (demoSource !== 'artifact' && demoSource !== 'local-tts')) return;
    halt();
    void audioContext().resume().catch(() => {});
    setPlaying('alternate');
    const baseGen = playGeneration.current;
    playDemo('alternate', () => {
      if (baseGen !== playGeneration.current) return;
      const timer = window.setTimeout(() => {
        alternateGapTimer.current = null;
        if (baseGen !== playGeneration.current) return;
        playMine('alternate', () => {
          if (baseGen === playGeneration.current) setPlaying(null);
        });
      }, 250);
      alternateGapTimer.current = timer;
    });
  };

  const finishTake = async (blob: Blob, failed: boolean, takeGeneration: number) => {
    stopStream(activeStream.current);
    activeStream.current = null;
    activeRecorder.current = null;
    if (takeGeneration !== generation.current) return;
    setRecording(false);
    if (failed || !blob.size) {
      setError('没有录到声音，请检查麦克风权限后再试。');
      return;
    }
    const buffer = await decodeAudio(audioContext(), blob);
    if (takeGeneration !== generation.current) return;
    if (!buffer) {
      setError('这段录音无法回放，请再试一次。');
      return;
    }
    mineBuffer.current = buffer;
    setHasTake(true);
    setTakeSeconds(buffer.duration);
  };

  const canRecord = useMemo(
    () => typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia) && recordingMimeType() !== null,
    [],
  );

  const record = async () => {
    if (recording) {
      activeRecorder.current?.stop();
      return;
    }
    if (!canRecord) {
      setError('当前浏览器不支持录音，仍可点「听原句」。');
      return;
    }
    halt();
    setRecording(true);
    setError('');
    const takeGeneration = generation.current;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // The permission prompt can outlive the component: if this effect generation is gone,
      // the late stream is released immediately and never reaches a MediaRecorder.
      if (takeGeneration !== generation.current) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      activeStream.current = stream;
      activeRecorder.current = openRecorder(stream, recordingMimeType() ?? '', (blob, failed) => {
        void finishTake(blob, failed, takeGeneration);
      });
    } catch (failure) {
      if (takeGeneration !== generation.current) return;
      stopStream(activeStream.current);
      activeStream.current = null;
      activeRecorder.current = null;
      setRecording(false);
      const name = failure && typeof failure === 'object' && 'name' in failure ? String((failure as { name: unknown }).name) : '';
      setError(
        name === 'NotAllowedError' || name === 'SecurityError'
          ? '麦克风未获授权，仍可点「听原句」；开启权限后可重试跟读。'
          : name === 'NotFoundError' || name === 'DevicesNotFoundError'
            ? '未检测到麦克风，仍可点「听原句」。'
            : name === 'NotSupportedError'
              ? '当前浏览器不支持录音，仍可点「听原句」。'
              : '没有录到声音，请检查麦克风权限后再试。',
      );
    }
  };

  const save = async () => {
    if (!note.trim() || saving || !sessionId) return;
    setSaving(true);
    setError('');
    const opGen = generation.current;
    try {
      const result = await saveShadowObservation({ mountId, nodeId, note: note.trim() });
      if (opGen !== generation.current) return;
      if (result.observation) {
        setObservations(current => [result.observation!, ...current.filter(item => item.id !== result.observation!.id)]);
      }
      setNote('');
    } catch (failure) {
      if (opGen !== generation.current) return;
      setError(failure instanceof Error ? failure.message : '观察没有保存，请重试。');
    } finally {
      if (opGen === generation.current) setSaving(false);
    }
  };

  const statusId = `sl-status-${nodeId}`;
  const canDemo = demoSource === 'artifact' || demoSource === 'local-tts';
  const demoButtonLabel = playing === 'demo'
    ? '停止'
    : demoSource === 'loading'
      ? '加载本机声音…'
      : '听原句';
  const demoDisabled = recording || !canDemo || playing === 'mine' || playing === 'alternate';
  const recordDisabled = !canRecord;
  const mineDisabled = recording || playing === 'demo' || playing === 'alternate';
  const alternateDisabled = recording || playing === 'demo' || playing === 'mine' || !hasTake || !canDemo;

  const statusText = playing === 'demo'
    ? '正在播放原句…'
    : playing === 'mine'
      ? '正在回听你的录音…'
      : playing === 'alternate'
        ? '连播对比：先原句，再你的录音。'
        : recording
          ? '正在录音，说完点「停止录音」（最长 20 秒）。'
          : demoSource === 'loading'
            ? '正在读取本机朗读声音，你也可以先跟读一遍。'
            : demoSource === 'unavailable'
              ? '当前设备暂无匹配的本机朗读声音，仍可跟读并回听自己。'
              : demoSource === 'local-tts'
                ? '使用本机合成音朗读。'
                : '';
  const sourceTag = demoSource === 'artifact'
    ? '示范音'
    : demoSource === 'local-tts'
      ? '本机合成音'
      : null;
  const noteVisible = hasTake || observations.length > 0 || noteOpen;

  return (
    <div
      className="sl-loop"
      data-mount={mountId}
      data-node={nodeId}
      {...(sessionId ? { 'data-session': sessionId } : {})}
      data-demo-source={demoSource}
      data-playing={playing ?? 'none'}
      data-take={hasTake}
    >
      <p className="sl-title">
        <span className="sl-heading">跟读一句</span>
        {sourceTag && <span className="sl-source">{sourceTag}</span>}
        <span className="sl-sentence">「{label}」</span>
      </p>
      <div className="sl-lanes">
        <button
          type="button"
          className="sl-action"
          disabled={demoDisabled}
          {...(demoSource === 'unavailable' ? { 'aria-describedby': statusId } : {})}
          onClick={() => startPlaying('demo')}
        >
          {demoButtonLabel}
        </button>
        <button type="button" className="sl-action sl-action-record" disabled={recordDisabled && !recording} onClick={() => void record()}>
          {recording ? '停止录音' : hasTake ? '重录一遍' : '跟读一遍'}
        </button>
        {hasTake && (
          <>
            <button
              type="button"
              className="sl-action"
              disabled={mineDisabled}
              onClick={() => startPlaying('mine')}
            >
              {playing === 'mine' ? '停止' : `听自己 · ${takeSeconds.toFixed(1)}秒`}
            </button>
            {canDemo && (
              <button type="button" className="sl-action sl-action-alt" disabled={alternateDisabled} onClick={alternate}>
                {playing === 'alternate' ? '停止' : '连播对比'}
              </button>
            )}
          </>
        )}
      </div>
      <p className="sl-status" id={statusId} role="status">
        {statusText}
        <span className="sl-privacy">录音仅留在本页内存，不上传</span>
      </p>
      {error && <p className="sl-error" role="alert">{error}</p>}
      {sessionId && noteVisible && (
        <div className="sl-note">
          <label className="sl-note-label" htmlFor={`sl-note-${nodeId}`}>记一句下次要调整的地方</label>
          <div className="sl-note-row">
            <input
              id={`sl-note-${nodeId}`}
              className="sl-note-input"
              maxLength={240}
              value={note}
              placeholder="例如：重音落在第二个音节，句尾不要拖"
              onChange={event => setNote(event.target.value)}
            />
            <button type="button" className="sl-action sl-action-save" disabled={!note.trim() || saving} onClick={() => void save()}>
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </div>
      )}
      {sessionId && !noteVisible && (
        <button type="button" className="text-button" onClick={() => setNoteOpen(true)}>
          + 记一句调整点
        </button>
      )}
      {observations.length > 0 && (
        <ul className="sl-observations" aria-label="已保存的跟读观察">
          {observations.map(item => (
            <li key={item.id}>{item.sentence !== undefined && <q>{item.sentence}</q>}<span>{item.note}</span></li>
          ))}
        </ul>
      )}
    </div>
  );
}

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  decodeAudio, fetchShadowObservations, openRecorder, playBuffer, recordingMimeType, saveShadowObservation, stopStream,
  type ShadowObservationView,
} from './shadow-loop';
import './shadow-loop.css';

/**
 * 一句话跟读回听：示范音来自作品挂载引用的资产；本人录音只留在本页内存。
 * 每次录完立刻释放麦克风轨道，重录替换上一段，卸载时停止播放并释放全部资源。
 */
export function ShadowLoop({ sessionId, mountId, nodeId, assetId, label, resolve }: {
  readonly sessionId: string;
  readonly mountId: string;
  readonly nodeId: string;
  readonly assetId: string;
  readonly label: string;
  readonly resolve: ((assetId: string) => Blob | null | Promise<Blob | null>) | undefined;
}) {
  const context = useRef<AudioContext | null>(null);
  const stopPlaying = useRef<(() => void) | null>(null);
  const activeStream = useRef<MediaStream | null>(null);
  const activeRecorder = useRef<{ stop(): void } | null>(null);
  const generation = useRef(0);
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
  const [observations, setObservations] = useState<readonly ShadowObservationView[]>([]);
  const [saving, setSaving] = useState(false);

  const audioContext = useCallback(() => (context.current ??= new AudioContext()), []);
  const halt = useCallback(() => { stopPlaying.current?.(); stopPlaying.current = null; setPlaying(null); }, []);

  useEffect(() => {
    let active = true;
    setDemoReady(false);
    setHasTake(false);
    Promise.resolve().then(() => active ? resolveRef.current?.(assetId) : null)
      .then(blob => (blob instanceof Blob ? decodeAudio(audioContext(), blob) : null))
      .then(buffer => { if (active && buffer) { demoBuffer.current = buffer; setDemoReady(true); } })
      .catch(() => {});
    fetchShadowObservations(mountId).then(setObservations).catch(() => {});
    return () => {
      generation.current += 1;
      active = false;
      halt();
      activeRecorder.current?.stop();
      stopStream(activeStream.current);
      demoBuffer.current = null;
      mineBuffer.current = null;
      void context.current?.close().catch(() => {});
      context.current = null;
    };
  // resolve is read through a ref: an unstable resolver identity from a parent re-render
  // must not tear down an in-progress recording; only a real assetId/mount change resets this effect.
  }, [assetId, mountId, audioContext, halt]);

  const play = (which: 'demo' | 'mine', onEnded?: () => void) => {
    const buffer = which === 'demo' ? demoBuffer.current : mineBuffer.current;
    if (!buffer) return;
    halt();
    setPlaying(which);
    stopPlaying.current = playBuffer(audioContext(), buffer, () => { stopPlaying.current = null; setPlaying(null); onEnded?.(); });
  };

  const alternate = () => play('demo', () => play('mine'));

  const finishTake = async (blob: Blob, failed: boolean, takeGeneration: number) => {
    stopStream(activeStream.current);
    activeStream.current = null;
    activeRecorder.current = null;
    if (takeGeneration !== generation.current) return;
    setRecording(false);
    if (failed || !blob.size) { setError('没有录到声音，请检查麦克风权限后再试。'); return; }
    const buffer = await decodeAudio(audioContext(), blob);
    if (takeGeneration !== generation.current) return;
    if (!buffer) { setError('这段录音无法回放，请再试一次。'); return; }
    mineBuffer.current = buffer;
    setHasTake(true);
    setTakeSeconds(buffer.duration);
  };

  const record = async () => {
    if (recording) { activeRecorder.current?.stop(); return; }
    const mimeType = recordingMimeType();
    if (!mimeType || !navigator.mediaDevices?.getUserMedia) { setError('这个浏览器暂时不能录音，仍可以听示范。'); return; }
    halt();
    setRecording(true);
    setError('');
    const takeGeneration = generation.current;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // The permission prompt can outlive the component: if this effect generation is gone,
      // the late stream is released immediately and never reaches a MediaRecorder.
      if (takeGeneration !== generation.current) { stream.getTracks().forEach(track => track.stop()); return; }
      activeStream.current = stream;
      activeRecorder.current = openRecorder(stream, mimeType, (blob, failed) => { void finishTake(blob, failed, takeGeneration); });
    } catch (failure) {
      stopStream(activeStream.current);
      activeStream.current = null;
      setRecording(false);
      setError(failure instanceof Error ? failure.message : '没有录到声音，请检查麦克风权限后再试。');
    }
  };

  const save = async () => {
    if (!note.trim() || saving) return;
    setSaving(true);
    setError('');
    try {
      const result = await saveShadowObservation({ mountId, nodeId, note: note.trim() });
      if (result.observation) setObservations(current => [result.observation!, ...current.filter(item => item.id !== result.observation!.id)]);
      setNote('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '观察没有保存，请重试。');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="sl-loop" data-mount={mountId} data-node={nodeId} data-session={sessionId} data-ready={demoReady} data-take={hasTake} data-take-seconds={takeSeconds.toFixed(2)} data-playing={playing ?? 'none'}>
      <p className="sl-title">跟读对比<span className="sl-sentence">「{label}」</span></p>
      <div className="sl-lanes">
        <button type="button" className="sl-action" disabled={recording || !demoReady || playing !== null} onClick={() => play('demo')}>听示范</button>
        <button type="button" className="sl-action sl-action-record" disabled={playing !== null} onClick={record}>
          {recording ? '停止并回听' : hasTake ? '重录一遍' : '跟读一遍'}
        </button>
        <button type="button" className="sl-action" disabled={recording || !hasTake || playing !== null} onClick={() => play('mine')}>听自己</button>
        <button type="button" className="sl-action sl-action-alt" disabled={recording || !demoReady || !hasTake || playing !== null} onClick={alternate}>交替连播</button>
      </div>
      <p className="sl-status" role="status">
        {playing === 'alternate' ? '先示范，再你的录音。' : playing ? '正在播放…' : recording ? '正在录音，再点一次停止。' : demoReady ? '示范音已就位。' : '示范音暂不可读取，仍可录制并回听自己。'}
        <span className="sl-privacy">录音只留在本页内存，不会上传。</span>
      </p>
      {error && <p className="sl-error" role="alert">{error}</p>}
      <div className="sl-note">
        <label className="sl-note-label" htmlFor={`sl-note-${nodeId}`}>记一句下次要调整的地方</label>
        <div className="sl-note-row">
          <input id={`sl-note-${nodeId}`} className="sl-note-input" maxLength={240} value={note} placeholder="例如：重音落在第二个音节，句尾不要拖" onChange={event => setNote(event.target.value)} />
          <button type="button" className="sl-action sl-action-save" disabled={!note.trim() || saving} onClick={save}>{saving ? '保存中…' : '保存观察'}</button>
        </div>
      </div>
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

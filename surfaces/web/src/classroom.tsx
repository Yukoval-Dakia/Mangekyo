import { memo, useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { api, ApiError, requestId } from './api';
import { PageTitle } from './workspace';
import { rejected, rememberRoom, roomApi, sameClassroom, writeRoom, type Classroom, type ClassroomWrite } from './classroom-contract';
import { ClassroomLesson } from './classroom-turns';
import { Dictation } from './classroom-voice';
import { Icon } from './icons';
import { Banner, Button, Chip, FloatingToolbar, LoadingIndicator, SurfaceCard } from './ui';
import './classroom.css';

type Action = 'adjust' | 'advance' | 'skip' | 'finish' | 'archive';
const states = { active: '上课中', finished: '已结课', archived: '已归档' };
const ADJUST_PRESETS = ['放慢一点，多举直观例子', '这部分已懂，直接上变式题检验', '换一个生活类比重新讲'];

const ClassroomControls = memo(function ClassroomControls({
  room, disabled, busy, hasPendingRetry, writeError, onAction, onRetryPending,
}: {
  room: Classroom; disabled: boolean; busy: boolean; hasPendingRetry: boolean; writeError: string;
  onAction: (action: Action, note?: string) => Promise<boolean>; onRetryPending: () => void;
}) {
  const [note, setNote] = useState('');
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [confirmFinish, setConfirmFinish] = useState(false);
  const hasPendingSteps = room.steps.some(step => step.status === 'pending');

  useEffect(() => {
    if (!confirmFinish) return;
    const t = window.setTimeout(() => setConfirmFinish(false), 4500);
    return () => window.clearTimeout(t);
  }, [confirmFinish]);

  async function submitAdjust() {
    if (await onAction('adjust', note)) { setNote(''); setAdjustOpen(false); }
  }

  function onNoteKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
      e.preventDefault();
      if (!disabled && hasPendingSteps) void submitAdjust();
    }
  }

  return (
    <div className="classroom-controls-wrap">
      {room.status === 'active' && room.adjustmentFailed && <Banner tone="amber">这次调整没有完成。可以继续当前步骤，或重新调整后续节奏。</Banner>}
      {writeError && (
        <Banner tone="danger" action={hasPendingRetry && !busy ? <Button variant="tonal" size="sm" onClick={onRetryPending}>重发原请求</Button> : undefined}>
          {writeError}
        </Banner>
      )}
      {busy && <LoadingIndicator inline label="正在同步课堂进度…" />}
      {room.status === 'active' && room.activeStepId && adjustOpen && (
        <SurfaceCard className="classroom-adjust-panel" tone="low" pad="compact">
          <div className="classroom-quick" role="group" aria-label="快捷调整建议">
            {ADJUST_PRESETS.map(p => <Chip key={p} selected={note.trim() === p} onClick={() => setNote(p)}>{p}</Chip>)}
          </div>
          <label className="field classroom-field">
            希望后面怎么调整？
            <textarea rows={2} maxLength={500} value={note} disabled={disabled} placeholder="例如：多讲一步推导，或直接进入独立练习…"
              onChange={e => setNote(e.target.value)} onKeyDown={onNoteKeyDown} />
          </label>
          <div className="classroom-adjust-foot">
            <Dictation append={spoken => setNote(prev => (prev ? `${prev} ${spoken}` : spoken).slice(0, 500))} />
            <div className="classroom-adjust-actions">
              <Button variant="text" size="sm" onClick={() => setAdjustOpen(false)}>取消</Button>
              <Button variant="filled" size="sm" disabled={disabled || !hasPendingSteps} onClick={() => void submitAdjust()}>应用调整</Button>
            </div>
          </div>
        </SurfaceCard>
      )}
      {room.status === 'active' && (
        <FloatingToolbar ariaLabel="课堂节奏控制" className="classroom-floating-bar">
          {room.activeStepId && hasPendingSteps && (
            <Button variant={adjustOpen ? 'tonal' : 'text'} size="sm" disabled={disabled} aria-expanded={adjustOpen} onClick={() => setAdjustOpen(o => !o)}>微调节奏</Button>
          )}
          {room.activeStepId && <Button variant="text" size="sm" disabled={disabled} onClick={() => void onAction('skip')}>跳过本步</Button>}
          {room.activeStepId && <Button variant="filled" size="sm" disabled={disabled} trailingIcon={<Icon name="arrow" />} onClick={() => void onAction('advance')}>下一步</Button>}
          {confirmFinish ? (
            <>
              <Button variant="danger" size="sm" disabled={disabled} onClick={() => { setConfirmFinish(false); void onAction('finish'); }}>确认结束本课</Button>
              <Button variant="text" size="sm" onClick={() => setConfirmFinish(false)}>取消</Button>
            </>
          ) : <Button variant="text" size="sm" disabled={disabled} onClick={() => setConfirmFinish(true)}>结束本课</Button>}
        </FloatingToolbar>
      )}
      {room.status === 'finished' && <div className="classroom-end-actions"><Button variant="filled" disabled={disabled} onClick={() => void onAction('archive')}>归档课堂</Button></div>}
      {room.status === 'archived' && !room.carePause && (
        <div className="classroom-end-actions"><Button variant="tonal" href={'/classroom?from=' + encodeURIComponent(room.id)}>按这个主题另开一课</Button></div>
      )}
    </div>
  );
});

export function ClassroomRoom({ id, onOpenAiActivity }: { id: string; onOpenAiActivity?: (() => void) | undefined }) {
  const [room, setRoom] = useState<Classroom>();
  const [syncing, setSyncing] = useState(false);
  const [readError, setReadError] = useState('');
  const [writeError, setWriteError] = useState('');
  const [pending, setPending] = useState<ClassroomWrite>();
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const sending = useRef(false);
  const reads = useRef(0);
  const rememberedRef = useRef('');
  const roomRef = useRef(room);
  roomRef.current = room;

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read(silent = false) {
      clearTimeout(timer);
      const seq = ++reads.current;
      if (document.hidden || sending.current) return;
      if (silent && roomRef.current) setSyncing(true);
      try {
        const next = await api<Classroom>(roomApi(id), { signal: controller.signal });
        if (next.id !== id) throw new Error();
        if (controller.signal.aborted || seq !== reads.current) return;
        setRoom(prev => (sameClassroom(prev, next) ? prev : next));
        setSyncing(false);
        setReadError('');
        const tag = `${id}:${next.topic}`;
        if (rememberedRef.current !== tag) { rememberedRef.current = tag; rememberRoom(id, next.topic); }
        if (!controller.signal.aborted && next.status === 'active') {
          timer = setTimeout(() => void read(false), next.generation === 'pending' ? 3000 : 12_000);
        }
      } catch (error) {
        if (controller.signal.aborted || seq !== reads.current) return;
        setSyncing(false);
        if ((error instanceof ApiError && (error.status === 403 || error.status === 404)) || !roomRef.current) {
          setRoom(undefined);
          setReadError(error instanceof ApiError && error.status === 404 ? '当前无法访问这节课。' : '暂时无法读取课堂。');
        }
      }
    }
    const visibility = () => { if (!document.hidden) void read(true); };
    void read(false);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pageshow', visibility);
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', visibility); window.removeEventListener('pageshow', visibility); };
  }, [id, reload]);

  const executeWrite = useCallback(async (op: ClassroomWrite): Promise<boolean> => {
    sending.current = true; reads.current++; setBusy(true); setWriteError(''); setPending(op);
    try {
      const next = await writeRoom(op);
      if (next.id !== id) throw new Error();
      if (!document.hidden) setRoom(prev => (sameClassroom(prev, next) ? prev : next));
      setPending(undefined);
      return true;
    } catch (failure) {
      if (rejected(failure)) setPending(undefined);
      if (failure instanceof ApiError && [403, 404].includes(failure.status)) setRoom(undefined);
      setWriteError(failure instanceof ApiError ? failure.message : '尚未收到操作回执，可重发原请求。');
      return false;
    } finally { sending.current = false; setBusy(false); setReload(n => n + 1); }
  }, [id]);

  const handleAction = useCallback(async (action: Action, note?: string): Promise<boolean> => {
    const current = roomRef.current;
    if (!current || sending.current || pending) return false;
    const trimmed = note?.trim();
    return executeWrite({
      path: roomApi(id) + '/' + action,
      body: { requestId: requestId(), expectedRev: current.rev, ...(action === 'adjust' && trimmed ? { note: trimmed } : {}) },
    });
  }, [executeWrite, id, pending]);

  const handleRetryPending = useCallback(() => { if (pending && !sending.current) void executeWrite(pending); }, [executeWrite, pending]);
  const handleAdvance = useCallback(() => { void handleAction('advance'); }, [handleAction]);

  if (!room) {
    return readError ? (
      <Banner tone="danger" action={<><Button variant="tonal" size="sm" onClick={() => setReload(n => n + 1)}>重新读取</Button><Button variant="text" size="sm" href="/classroom">返回课堂</Button></>}>
        {readError}
      </Banner>
    ) : <LoadingIndicator label="正在进入课堂…" />;
  }

  const actionsDisabled = busy || !!pending || room.generation === 'pending';
  return (
    <div className="classroom-room">
      <PageTitle title={room.topic} meta={`${states[room.status]} · ${room.minutes} 分钟${syncing ? ' · 同步中…' : ''}`}>
        {!room.carePause && room.steps.length > 0 && (
          <Button variant="tonal" size="sm" icon={<Icon name="document" />} href={'/classroom/' + encodeURIComponent(room.id) + '/print'}>打印讲义</Button>
        )}
      </PageTitle>
      <ClassroomLesson key={room.sessionId} room={room} visible onOpenAiActivity={onOpenAiActivity}
        onAdvance={room.status === 'active' && room.activeStepId ? handleAdvance : undefined} actionDisabled={actionsDisabled} />
      {room.generation === 'pending' && <p role="status" className="visually-hidden">正在备课…</p>}
      <ClassroomControls room={room} disabled={actionsDisabled} busy={busy} hasPendingRetry={Boolean(pending)}
        writeError={writeError} onAction={handleAction} onRetryPending={handleRetryPending} />
    </div>
  );
}

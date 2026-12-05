import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, requestId } from './api';
import { PageTitle } from './workspace';
import {
  rejected, rememberRoom, roomApi, sameClassroom, writeRoom,
  type Classroom, type ClassroomWrite, type HandoutBlock,
} from './classroom-contract';
import { ClassroomGenerationProgress } from './classroom-progress';
import { ClassroomLesson } from './classroom-turns';
import { ClassroomHandoutPane } from './ClassroomHandoutPane';
import { ClassroomCopilotPane } from './ClassroomCopilotPane';
import { Icon } from './icons';
import { Banner, Button, FloatingToolbar, LoadingIndicator } from './ui';
import './classroom.css';

type Action = 'advance' | 'skip' | 'finish' | 'archive';
const states = { active: '上课中', finished: '已结课', archived: '已归档' };

export function ClassroomRoom({ id, onOpenAiActivity }: { id: string; onOpenAiActivity?: (() => void) | undefined }) {
  const [room, setRoom] = useState<Classroom>();
  const [readError, setReadError] = useState('');
  const [writeError, setWriteError] = useState('');
  const [pending, setPending] = useState<ClassroomWrite>();
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [reload, setReload] = useState(0);
  const focusStorageKey = `classroom:focus:${id}`;
  const [focusedBlockId, setFocusedBlockId] = useState<string | null>(() => {
    try { return sessionStorage.getItem(focusStorageKey); } catch { return null; }
  });
  const [prefillPrompt, setPrefillPrompt] = useState<string>();
  const sending = useRef(false);
  const reads = useRef(0);
  const roomRef = useRef(room);
  roomRef.current = room;
  const rememberedRef = useRef('');

  useEffect(() => {
    try {
      if (focusedBlockId) sessionStorage.setItem(focusStorageKey, focusedBlockId);
      else sessionStorage.removeItem(focusStorageKey);
    } catch { /* ignore storage restrictions */ }
  }, [focusStorageKey, focusedBlockId]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read(interactive: boolean) {
      clearTimeout(timer);
      const seq = ++reads.current;
      if (sending.current || document.hidden) return;
      if (interactive) setSyncing(true);
      try {
        const next = await api<Classroom>(roomApi(id), { signal: controller.signal, cache: 'no-store' });
        if (controller.signal.aborted || seq !== reads.current) return;
        if (next.id !== id) throw new Error('Classroom identity mismatch');
        setRoom(prev => (sameClassroom(prev, next) ? prev : next));
        setReadError('');
        setSyncing(false);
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
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pageshow', visibility);
    };
  }, [id, reload]);

  const executeWrite = useCallback(async (op: ClassroomWrite): Promise<boolean> => {
    sending.current = true;
    reads.current++;
    setBusy(true);
    setWriteError('');
    setPending(op);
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
    } finally {
      sending.current = false;
      setBusy(false);
      setReload(n => n + 1);
    }
  }, [id]);

  const handleAction = useCallback(async (action: Action): Promise<boolean> => {
    const current = roomRef.current;
    if (!current || sending.current || pending) return false;
    return executeWrite({
      path: roomApi(id) + '/' + action,
      body: { requestId: requestId(), expectedRev: current.rev },
    });
  }, [executeWrite, id, pending]);

  const handleRoomUpdated = useCallback((next: Classroom) => {
    setRoom(prev => (sameClassroom(prev, next) ? prev : next));
  }, []);

  const handleHandoutUpdated = useCallback(() => {
    setReload(n => n + 1);
  }, []);

  const handleFocusBlock = useCallback((block: HandoutBlock, prefill?: string) => {
    setFocusedBlockId(block.id);
    if (prefill) setPrefillPrompt(prefill);
  }, []);

  const focusedBlock = useMemo(
    () => room?.handout?.blocks.find(b => b.id === focusedBlockId) ?? null,
    [room?.handout?.blocks, focusedBlockId],
  );

  if (!room) {
    return readError ? (
      <Banner
        tone="danger"
        action={
          <>
            <Button variant="tonal" size="sm" onClick={() => setReload(n => n + 1)}>重新读取</Button>
            <Button variant="text" size="sm" href="/classroom">返回课堂</Button>
          </>
        }
      >
        {readError}
      </Banner>
    ) : <LoadingIndicator label="正在进入课堂…" />;
  }

  const actionsDisabled = busy || !!pending || room.generation === 'pending';
  const hasHandout = Boolean(room.handout && room.handout.blocks.length > 0);
  const canPrint = !room.carePause && (hasHandout || room.steps.length > 0);

  return (
    <div className="classroom-room" data-v2={hasHandout || undefined}>
      <PageTitle title={room.topic} meta={`${states[room.status]} · ${room.minutes} 分钟${syncing ? ' · 同步中…' : ''}`}>
        <div className="classroom-title-actions">
          {canPrint && (
            <Button variant="tonal" size="sm" icon={<Icon name="document" />} href={'/classroom/' + encodeURIComponent(room.id) + '/print'}>
              打印讲义
            </Button>
          )}
          {room.status !== 'archived' && (
            <Button variant="text" size="sm" disabled={actionsDisabled} onClick={() => void handleAction('archive')}>
              收课归档
            </Button>
          )}
        </div>
      </PageTitle>

      {writeError && (
        <Banner
          tone="danger"
          action={pending && !busy ? <Button variant="tonal" size="sm" onClick={() => void executeWrite(pending)}>重发原请求</Button> : undefined}
        >
          {writeError}
        </Banner>
      )}

      {room.generation === 'pending' && !hasHandout ? (
        <ClassroomGenerationProgress active resetKey={room.id} onOpenAiActivity={onOpenAiActivity} />
      ) : hasHandout ? (
        <div className="classroom-split-layout">
          <ClassroomHandoutPane
            room={room}
            focusedBlockId={focusedBlockId}
            onFocusBlock={handleFocusBlock}
            onRoomUpdated={handleRoomUpdated}
            onArchive={() => handleAction('archive')}
            archiving={busy}
          />
          <ClassroomCopilotPane
            room={room}
            focusedBlock={focusedBlock}
            prefillPrompt={prefillPrompt}
            onClearPrefill={() => setPrefillPrompt(undefined)}
            onClearFocus={() => setFocusedBlockId(null)}
            onHandoutUpdated={handleHandoutUpdated}
          />
        </div>
      ) : (
        <>
          <ClassroomLesson
            key={room.sessionId}
            room={room}
            visible
            onOpenAiActivity={onOpenAiActivity}
            onAdvance={room.status === 'active' && room.activeStepId ? () => void handleAction('advance') : undefined}
            actionDisabled={actionsDisabled}
          />
          {room.status !== 'archived' && (
            <FloatingToolbar className="classroom-toolbar" ariaLabel="课堂操作">
              {room.status === 'active' && room.activeStepId && (
                <Button variant="filled" size="sm" disabled={actionsDisabled} onClick={() => void handleAction('advance')}>
                  继续下一步
                </Button>
              )}
              <Button variant="tonal" size="sm" disabled={actionsDisabled} onClick={() => void handleAction('archive')}>
                收课归档
              </Button>
            </FloatingToolbar>
          )}
        </>
      )}
    </div>
  );
}

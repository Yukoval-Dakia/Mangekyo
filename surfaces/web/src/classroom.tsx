import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, requestId } from './api';
import { PageTitle } from './workspace';
import {
  rejected, rememberRoom, roomApi, roomPath, sameClassroom, writeRoom,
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
type RoomIo = { readError: string; writeError: string; pending?: ClassroomWrite | undefined; busy: boolean; syncing: boolean };
const STATES: Record<Classroom['status'], string> = { active: '上课中', finished: '已结课', archived: '已归档' };

export function ClassroomRoom({ id, onOpenAiActivity }: { id: string; onOpenAiActivity?: (() => void) | undefined }) {
  const [room, setRoom] = useState<Classroom>();
  const [io, setIo] = useState<RoomIo>({ readError: '', writeError: '', busy: false, syncing: false });
  const [reload, setReload] = useState(0);
  const focusKey = `classroom:focus:${id}`;
  const [focus, setFocus] = useState<{ blockId: string | null; prefill?: string | undefined }>(() => {
    try {
      return { blockId: sessionStorage.getItem(focusKey) };
    } catch {
      return { blockId: null };
    }
  });
  const sending = useRef(false);
  const reads = useRef(0);
  const roomRef = useRef(room);
  roomRef.current = room;
  const rememberedRef = useRef('');

  const patchIo = useCallback((p: Partial<RoomIo>) => setIo(prev => ({ ...prev, ...p })), []);
  const applyRoom = useCallback((next: Classroom) => setRoom(prev => (sameClassroom(prev, next) ? prev : next)), []);

  useEffect(() => {
    try {
      if (focus.blockId) sessionStorage.setItem(focusKey, focus.blockId);
      else sessionStorage.removeItem(focusKey);
    } catch { /* ignore storage restrictions */ }
  }, [focusKey, focus.blockId]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read(interactive: boolean) {
      clearTimeout(timer);
      const seq = ++reads.current;
      if (sending.current || document.hidden) return;
      if (interactive) patchIo({ syncing: true });
      try {
        const next = await api<Classroom>(roomApi(id), { signal: controller.signal, cache: 'no-store' });
        if (controller.signal.aborted || seq !== reads.current) return;
        if (next.id !== id) throw new Error('Classroom identity mismatch');
        applyRoom(next);
        patchIo({ readError: '', syncing: false });
        const tag = `${id}:${next.topic}`;
        if (rememberedRef.current !== tag) {
          rememberedRef.current = tag;
          rememberRoom(id, next.topic);
        }
        if (!controller.signal.aborted && next.status === 'active') {
          timer = setTimeout(() => void read(false), next.generation === 'pending' ? 3000 : 12_000);
        }
      } catch (error) {
        if (controller.signal.aborted || seq !== reads.current) return;
        const fatal = (error instanceof ApiError && (error.status === 403 || error.status === 404)) || !roomRef.current;
        if (fatal) setRoom(undefined);
        patchIo({
          syncing: false,
          ...(fatal ? { readError: error instanceof ApiError && error.status === 404 ? '当前无法访问这节课。' : '暂时无法读取课堂。' } : {}),
        });
      }
    }
    const visibility = () => {
      if (!document.hidden) void read(true);
    };
    void read(false);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pageshow', visibility);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pageshow', visibility);
    };
  }, [applyRoom, id, patchIo, reload]);

  const executeWrite = useCallback(async (op: ClassroomWrite): Promise<boolean> => {
    sending.current = true;
    reads.current++;
    patchIo({ busy: true, writeError: '', pending: op });
    try {
      const next = await writeRoom(op);
      if (next.id !== id) throw new Error();
      if (!document.hidden) applyRoom(next);
      patchIo({ pending: undefined });
      return true;
    } catch (failure) {
      if (failure instanceof ApiError && [403, 404].includes(failure.status)) setRoom(undefined);
      patchIo({
        ...(rejected(failure) ? { pending: undefined } : {}),
        writeError: failure instanceof ApiError ? failure.message : '尚未收到操作回执，可重发原请求。',
      });
      return false;
    } finally {
      sending.current = false;
      patchIo({ busy: false });
      setReload(n => n + 1);
    }
  }, [applyRoom, id, patchIo]);

  const handleAction = useCallback(async (action: Action): Promise<boolean> => {
    const current = roomRef.current;
    if (!current || sending.current || io.pending) return false;
    return executeWrite({ path: `${roomApi(id)}/${action}`, body: { requestId: requestId(), expectedRev: current.rev } });
  }, [executeWrite, id, io.pending]);

  const handleHandoutUpdated = useCallback(() => setReload(n => n + 1), []);
  const handleFocusBlock = useCallback((block: HandoutBlock, prefill?: string) => {
    setFocus(prev => ({ blockId: block.id, prefill: prefill ?? prev.prefill }));
  }, []);
  const focusedBlock = useMemo(() => room?.handout?.blocks.find(b => b.id === focus.blockId) ?? null, [room?.handout?.blocks, focus.blockId]);

  if (!room) {
    return io.readError ? (
      <Banner tone="danger" action={<>
        <Button variant="tonal" size="sm" onClick={() => setReload(n => n + 1)}>重新读取</Button>
        <Button variant="text" size="sm" href="/classroom">返回课堂</Button>
      </>}>{io.readError}</Banner>
    ) : <LoadingIndicator label="正在进入课堂…" />;
  }

  const actionsDisabled = io.busy || Boolean(io.pending) || room.generation === 'pending';
  const hasHandout = Boolean(room.handout?.blocks.length);
  const canPrint = !room.carePause && (hasHandout || room.steps.length > 0);
  const canAdvance = room.status === 'active' && Boolean(room.activeStepId);

  return (
    <div className="classroom-room" data-v2={hasHandout || undefined}>
      <PageTitle title={room.topic} meta={`${STATES[room.status]} · ${room.minutes} 分钟${io.syncing ? ' · 同步中…' : ''}`}>
        <div className="classroom-title-actions">
          {canPrint && <Button variant="tonal" size="sm" icon={<Icon name="document" />} href={`${roomPath(room.id)}/print`}>打印讲义</Button>}
          {room.status !== 'archived' && <Button variant="text" size="sm" disabled={actionsDisabled} onClick={() => void handleAction('archive')}>收课归档</Button>}
        </div>
      </PageTitle>

      {io.writeError && (
        <Banner tone="danger" action={io.pending && !io.busy ? <Button variant="tonal" size="sm" onClick={() => void executeWrite(io.pending!)}>重发原请求</Button> : undefined}>
          {io.writeError}
        </Banner>
      )}

      {room.generation === 'pending' && !hasHandout ? (
        <ClassroomGenerationProgress active resetKey={room.id} onOpenAiActivity={onOpenAiActivity} />
      ) : hasHandout ? (
        <div className="classroom-split-layout">
          <ClassroomHandoutPane
            room={room} focusedBlockId={focus.blockId} onFocusBlock={handleFocusBlock}
            onRoomUpdated={applyRoom} onArchive={() => handleAction('archive')} archiving={io.busy}
          />
          <ClassroomCopilotPane
            room={room} focusedBlock={focusedBlock} prefillPrompt={focus.prefill}
            onClearPrefill={() => setFocus(prev => ({ ...prev, prefill: undefined }))}
            onClearFocus={() => setFocus(prev => ({ ...prev, blockId: null }))}
            onHandoutUpdated={handleHandoutUpdated}
          />
        </div>
      ) : (
        <>
          <ClassroomLesson
            key={room.sessionId} room={room} visible onOpenAiActivity={onOpenAiActivity}
            onAdvance={canAdvance ? () => void handleAction('advance') : undefined} actionDisabled={actionsDisabled}
          />
          {room.status !== 'archived' && (
            <FloatingToolbar className="classroom-toolbar" ariaLabel="课堂操作">
              {canAdvance && <Button variant="filled" size="sm" disabled={actionsDisabled} onClick={() => void handleAction('advance')}>继续下一步</Button>}
              <Button variant="tonal" size="sm" disabled={actionsDisabled} onClick={() => void handleAction('archive')}>收课归档</Button>
            </FloatingToolbar>
          )}
        </>
      )}
    </div>
  );
}

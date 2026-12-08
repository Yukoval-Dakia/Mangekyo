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
import { setDeskLensSpoilerShield } from './shell/desk-lens-events';
import { navigateSpa } from './shared/safe-navigation';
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
  const presentQueueRef = useRef<Set<string>>(new Set());
  const presentSentRef = useRef<Set<string>>(new Set());
  const presentingRef = useRef(false);

  const patchIo = useCallback((p: Partial<RoomIo>) => setIo(prev => ({ ...prev, ...p })), []);
  const applyRoom = useCallback((next: Classroom) => setRoom(prev => (sameClassroom(prev, next) ? prev : next)), []);

  useEffect(() => {
    presentQueueRef.current.clear();
    presentSentRef.current.clear();
  }, [id]);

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
        if (next.id !== id) {
          if (next.sessionId === id) {
            navigateSpa(roomPath(next.id));
            return;
          }
          throw new Error('Classroom identity mismatch');
        }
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

  const flushPresentQueue = useCallback(async () => {
    if (presentingRef.current) return;
    const current = roomRef.current;
    if (!current || current.status !== 'active' || !current.handout?.blocks.length) {
      presentQueueRef.current.clear();
      return;
    }
    const candidates = [...presentQueueRef.current]
      .filter(bid => {
        const blk = current.handout?.blocks.find(b => b.id === bid);
        return blk?.kind === 'explanation' && blk.status === 'unpresented' && !presentSentRef.current.has(bid);
      })
      .slice(0, 8);
    if (!candidates.length) {
      presentQueueRef.current.clear();
      return;
    }
    presentingRef.current = true;
    for (const bid of candidates) {
      presentQueueRef.current.delete(bid);
      presentSentRef.current.add(bid);
    }
    try {
      const next = await api<Classroom>(`${roomApi(current.id)}/handout-patch`, {
        method: 'POST',
        body: {
          requestId: requestId(),
          expectedRev: current.rev,
          operations: candidates.map(targetBlockId => ({ op: 'present', targetBlockId })),
        },
      });
      if (next.id === current.id) applyRoom(next);
    } catch {
      for (const bid of candidates) presentSentRef.current.delete(bid);
      setReload(n => n + 1);
    } finally {
      presentingRef.current = false;
      if (presentQueueRef.current.size > 0) void flushPresentQueue();
    }
  }, [applyRoom]);

  const queuePresentExplanation = useCallback((blockId: string) => {
    const current = roomRef.current;
    const blk = current?.handout?.blocks.find(b => b.id === blockId);
    if (!current || current.status !== 'active' || blk?.kind !== 'explanation' || blk.status !== 'unpresented') return;
    if (presentSentRef.current.has(blockId)) return;
    presentQueueRef.current.add(blockId);
    void flushPresentQueue();
  }, [flushPresentQueue]);

  const unpresentedExplanationKey = useMemo(
    () =>
      room?.status === 'active'
        ? (room.handout?.blocks ?? []).filter(b => b.kind === 'explanation' && b.status === 'unpresented').map(b => b.id).join(',')
        : '',
    [room?.status, room?.handout?.blocks],
  );

  useEffect(() => {
    if (!unpresentedExplanationKey || typeof IntersectionObserver === 'undefined') return;
    const ids = unpresentedExplanationKey.split(',').filter(Boolean);
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const blockId = entry.target.getAttribute('data-observe-block');
        if (!blockId) continue;
        const prevTimer = timers.get(blockId);
        if (entry.isIntersecting && entry.intersectionRatio >= 0.4) {
          if (!prevTimer) {
            timers.set(blockId, setTimeout(() => {
              timers.delete(blockId);
              queuePresentExplanation(blockId);
            }, 600));
          }
        } else if (prevTimer) {
          clearTimeout(prevTimer);
          timers.delete(blockId);
        }
      }
    }, { threshold: [0.4] });
    for (const blockId of ids) {
      const el = document.getElementById(`handout-block-${blockId}`);
      if (el) {
        el.setAttribute('data-observe-block', blockId);
        observer.observe(el);
      }
    }
    return () => {
      observer.disconnect();
      for (const t of timers.values()) clearTimeout(t);
    };
  }, [queuePresentExplanation, unpresentedExplanationKey]);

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
    if (block.kind === 'explanation' && block.status === 'unpresented') queuePresentExplanation(block.id);
  }, [queuePresentExplanation]);
  const focusedBlock = useMemo(
    () => room?.handout?.blocks.find(b => b.id === focus.blockId) ?? null,
    [room?.handout?.blocks, focus.blockId],
  );
  const nextExplanation = useMemo(
    () => (room?.status === 'active' ? room.handout?.blocks.find(b => b.kind === 'explanation' && b.status === 'unpresented') : undefined),
    [room?.status, room?.handout?.blocks],
  );
  const hasUnansweredQuestions = Boolean(
    room &&
      room.status !== 'archived' &&
      !room.handout?.archivedSnapshot &&
      room.handout?.blocks.some(b => b.kind === 'question' && b.status !== 'answered' && b.status !== 'skipped'),
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    setDeskLensSpoilerShield(
      hasUnansweredQuestions
        ? { active: true, label: '随堂题防剧透隔离', reason: '讲义内仍有未作答真题，右侧透镜仅给启发不剧透答案' }
        : { active: false },
    );
    return () => { setDeskLensSpoilerShield({ active: false }); };
  }, [hasUnansweredQuestions]);

  if (!room) {
    return io.readError ? (
      <Banner tone="danger" action={<>
        <Button variant="tonal" size="sm" onClick={() => setReload(n => n + 1)}>重新读取</Button>
        <Button variant="text" size="sm" href="/classroom">返回课堂</Button>
      </>}>{io.readError}</Banner>
    ) : (
      <LoadingIndicator label="正在进入课堂…" />
    );
  }

  const actionsDisabled = io.busy || Boolean(io.pending) || room.generation === 'pending';
  const hasHandout = Boolean(room.handout?.blocks.length);
  const canPrint = !room.carePause && (hasHandout || room.steps.length > 0);
  const canAdvance = room.status === 'active' && Boolean(room.activeStepId);
  const showLegacyToolbar = room.status !== 'archived' && !hasHandout && room.steps.length > 0;

  return (
    <div className="classroom-room" data-v2={hasHandout || undefined}>
      <PageTitle title={room.topic} meta={`${STATES[room.status]} · ${room.minutes} 分钟${io.syncing ? ' · 同步中…' : ''}`}>
        <div className="classroom-title-actions">
          {nextExplanation && (
            <Button variant="tonal" size="sm" onClick={() => {
              handleFocusBlock(nextExplanation);
              document.getElementById(`handout-block-${nextExplanation.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }}>继续下一段讲解</Button>
          )}
          {canPrint && (
            <Button variant="tonal" size="sm" icon={<Icon name="document" />} href={`${roomPath(room.id)}/print`}>打印讲义</Button>
          )}
          {room.status !== 'archived' && !showLegacyToolbar && (
            <Button variant="text" size="sm" disabled={actionsDisabled} onClick={() => void handleAction('archive')}>收课归档</Button>
          )}
        </div>
      </PageTitle>
      {io.writeError && (
        <Banner tone="danger" action={io.pending && !io.busy ? (
          <Button variant="tonal" size="sm" onClick={() => void executeWrite(io.pending!)}>重发原请求</Button>
        ) : undefined}>{io.writeError}</Banner>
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
          {showLegacyToolbar && (
            <FloatingToolbar className="classroom-toolbar" ariaLabel="课堂操作">
              {canAdvance && (
                <Button variant="filled" size="sm" disabled={actionsDisabled} onClick={() => void handleAction('advance')}>继续下一步</Button>
              )}
              <Button variant="tonal" size="sm" disabled={actionsDisabled} onClick={() => void handleAction('archive')}>收课归档</Button>
            </FloatingToolbar>
          )}
        </>
      )}
    </div>
  );
}

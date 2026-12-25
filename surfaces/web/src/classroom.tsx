import { companionMarkdown } from '@mangekyo/presentation-runtime';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, isCarePauseTurn, requestId, sessionPath, type Session } from './api';
import {
  CLASSROOM_STATUS_LABEL, CLASSROOM_STEP_STATUS, handoutDraftKey, rejected, rememberRoom, roomApi, roomPath, sameJson,
  writeRoom, type Classroom, type ClassroomWrite, type HandoutBlock,
} from './classroom-contract';
import { CuriosityEcho } from './CuriosityEcho';
import { ReadAloud } from './classroom-voice';
import { ClassroomCopilotPane } from './ClassroomCopilotPane';
import { ClassroomHandoutPane } from './ClassroomHandoutPane';
import { MathLabel } from './math-text';
import { Icon } from './icons';
import { readSession, type MountedSession } from './presentation/session-artifacts';
import { navigateSpa } from './shared/safe-navigation';
import { useAiActivity } from './shell/aiActivity';
import { useCheckCarePause } from './shell/care-pause';
import { InterleavedTurnBody } from './shell/CompanionThreadParts';
import { setClassroomCuriosityAllowed, setDeskLensSpoilerShield } from './shell/desk-lens-events';
import { Banner, Button, Chip, LoadingIndicator, SurfaceCard, useLiveResource } from './ui';
import { PageTitle } from './workspace';
import './classroom.css';

type Action = 'advance' | 'archive' | 'reprepare-handout';
type RoomIo = { readError: string; writeError: string; pending?: ClassroomWrite | undefined; busy: boolean; syncing: boolean };
const PREP_PHASES = ['理解你的学习目标、规划步骤', '准备讲解例题与直观图解', '整理讲义，即将呈现'] as const;

function waitingForLesson(room: Classroom) {
  if (room.generation !== 'pending') return false;
  if (!room.isDay1FirstLesson) return true;
  const blocks = room.handout?.blocks;
  return !room.steps.length && !room.activeStepId
    && !(blocks?.some(b => b.kind === 'explanation') && blocks.some(b => b.kind === 'question'));
}

function ClassroomGenerationProgress({ resetKey, onOpenAiActivity }: { resetKey: string; onOpenAiActivity?: (() => void) | undefined }) {
  const { activity } = useAiActivity({ pollIntervalMs: 5_000 });
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    setElapsed(0);
    const startedAt = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [resetKey]);

  if (elapsed >= 120) return (
    <Banner tone="amber" action={<Button variant="text" size="sm" href="/classroom">返回课堂</Button>}>
      这节课还没准备好。可以返回课堂重新开课，或稍后回来查看。
    </Banner>
  );
  const tasks = activity?.running.filter(item => item.kind === 'teaching' || item.slotType?.includes('Feedback')) ?? [];
  const [currentIndex, detail] = tasks.some(item => item.state === 'blocked')
    ? [1, '备课已暂停，可打开学习进度查看处理办法。']
    : activity?.recentTools.length
      ? [2, '讲解内容已就绪，正在整理讲义与图解。']
      : tasks.length > 0
        ? [1, `备课${tasks[0]!.state === 'running' ? '正在进行' : '排队准备中'}，正在准备讲解例题与直观图解。`]
        : [0, '同伴正在阅读你的主题并安排这节课的节奏。'];
  const mins = Math.floor(elapsed / 60);
  const secs = elapsed % 60;
  const elapsedLabel = elapsed < 60 ? `已用时 ${elapsed} 秒` : secs ? `已用时 ${mins} 分 ${secs} 秒` : `已用时 ${mins} 分钟`;

  return (
    <SurfaceCard className="classroom-progress" role="status" aria-live="polite">
      <div className="classroom-progress-head">
        <LoadingIndicator inline label="教研团正在备课" />
        <span className="classroom-progress-elapsed tnum">{elapsedLabel}</span>
      </div>
      <ol className="classroom-progress-steps">
        {PREP_PHASES.map((label, idx) => (
          <li key={label} data-state={idx < currentIndex ? 'done' : idx === currentIndex ? 'current' : 'todo'}>{label}</li>
        ))}
      </ol>
      <p className="classroom-progress-detail">{detail} 首次备课通常需要 1–2 分钟，就绪后会立即呈现。</p>
      {onOpenAiActivity && (
        <Button variant="text" size="sm" className="classroom-progress-link" onClick={onOpenAiActivity}>查看实时备课进度</Button>
      )}
    </SurfaceCard>
  );
}

function ClassroomLegacySteps({
  room, onAdvance, actionDisabled,
}: { room: Classroom; onAdvance?: (() => void) | undefined; actionDisabled: boolean }) {
  const [session, setSession] = useState<MountedSession>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void api<Session>(sessionPath(room.sessionId), { signal: controller.signal, cache: 'no-store' })
      .then(data => {
        if (controller.signal.aborted) return;
        setSession(readSession(data));
        setError('');
      })
      .catch(() => { if (!controller.signal.aborted) setError('暂时无法读取历史课堂内容。'); });
    return () => controller.abort();
  }, [room.sessionId, room.rev]);

  const turnsById = useMemo(() => new Map((session?.turns ?? []).map(t => [t.turnId, t])), [session]);
  return (
    <section className="classroom-stage" aria-label="课堂记录">
      {error && <Banner tone="danger">{error}</Banner>}
      {!room.steps.length ? <Banner tone="amber">这节课还没有学习记录。</Banner> : (
        <ol className="classroom-legacy-list">
          {room.steps.map((step, idx) => {
            const turn = step.turnId ? turnsById.get(step.turnId) : undefined;
            const mounts = step.turnId ? (session?.mounts ?? []).filter(m => m.turnId === step.turnId) : [];
            const isCare = Boolean(turn && isCarePauseTurn(turn));
            return (
              <li key={step.id} className="classroom-legacy-card" data-status={step.status}>
                <header className="classroom-legacy-head">
                  <strong>{idx + 1}. <MathLabel text={step.title} /></strong>
                  <Chip tone={step.status === 'active' ? 'sage' : 'neutral'}>{CLASSROOM_STEP_STATUS[step.status]}</Chip>
                </header>
                {(turn?.message || mounts.length > 0) && (
                  <div className="classroom-legacy-body">
                    <InterleavedTurnBody message={turn?.message ?? ''} mounts={mounts} live={false} />
                    {!isCare && turn?.message && <ReadAloud text={companionMarkdown(turn.message)} />}
                  </div>
                )}
                {step.status === 'active' && onAdvance && room.status === 'active' && (
                  <div className="classroom-legacy-foot">
                    <Button variant="filled" size="sm" disabled={actionDisabled} onClick={onAdvance}>继续下一步</Button>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

type RoomProps = { id: string; onOpenAiActivity?: (() => void) | undefined };

export function ClassroomRoom(props: RoomProps) {
  return <RoomView key={props.id} {...props} />;
}

function RoomView({ id, onOpenAiActivity }: RoomProps) {
  const [room, setRoom] = useState<Classroom>();
  useCheckCarePause(room?.carePause ? room.sessionId : undefined);
  const [io, setIo] = useState<RoomIo>({ readError: '', writeError: '', busy: false, syncing: false });
  const focusKey = `classroom:focus:${id}`;
  const [focus, setFocus] = useState<{
    blockId: string | null;
    prefill?: { key: string; prompt: string } | undefined;
  }>(() => {
    try { return { blockId: sessionStorage.getItem(focusKey) }; } catch { return { blockId: null }; }
  });
  const sending = useRef(false);
  const pollSeq = useRef(0);
  const pollHalted = useRef(false);
  const roomRef = useRef(room);
  roomRef.current = room;
  const rememberedRef = useRef('');
  const presentSentRef = useRef<Set<string>>(new Set());

  const patchIo = useCallback((p: Partial<RoomIo>) => setIo(prev => ({ ...prev, ...p })), []);
  const applyRoom = useCallback((next: Classroom) => setRoom(prev => {
    if (prev?.id === next.id && prev.rev > next.rev) return prev;
    return sameJson(prev, next) ? prev : next;
  }), []);

  useEffect(() => { presentSentRef.current.clear(); }, [id]);
  useEffect(() => {
    try {
      if (focus.blockId) sessionStorage.setItem(focusKey, focus.blockId);
      else sessionStorage.removeItem(focusKey);
    } catch { /* ignore storage restrictions */ }
  }, [focusKey, focus.blockId]);

  const classroomPoll = useLiveResource<Classroom>({
    path: roomApi(id),
    fetcher: useCallback(async (signal: AbortSignal) => {
      const seq = ++pollSeq.current;
      try {
        const next = await api<Classroom>(roomApi(id), { signal, cache: 'no-store' });
        if (signal.aborted || seq !== pollSeq.current) return next;
        if (next.id !== id) {
          if (next.sessionId === id) {
            pollHalted.current = true;
            navigateSpa(roomPath(next.id));
          } else {
            throw new Error('Classroom identity mismatch');
          }
          return next;
        }
        pollHalted.current = false;
        applyRoom(next);
        patchIo({ readError: '', syncing: false });
        const tag = `${id}:${next.topic}`;
        if (rememberedRef.current !== tag) {
          rememberedRef.current = tag;
          rememberRoom(id, next.topic);
        }
        return next;
      } catch (error) {
        if (!signal.aborted && seq === pollSeq.current) {
          const fatal = (error instanceof ApiError && [401, 403, 404, 410].includes(error.status)) || !roomRef.current;
          if (fatal || !(error instanceof ApiError)) pollHalted.current = true;
          if (fatal) setRoom(undefined);
          patchIo({
            syncing: false,
            ...(fatal ? { readError: error instanceof ApiError && error.status === 404 ? '当前无法访问这节课。' : '暂时无法读取课堂。' } : {}),
          });
        }
        throw error;
      }
    }, [applyRoom, id, patchIo]),
    pollIntervalMs: next => (next?.status === 'active' ? (waitingForLesson(next) ? 3_000 : 12_000) : 0),
    pollWhen: () => !sending.current && !pollHalted.current,
    onSyncStart: () => patchIo({ syncing: true }),
  });
  const reloadRoom = useCallback(() => {
    pollHalted.current = false;
    classroomPoll.reload(false, true);
  }, [classroomPoll.reload]);

  const markReadingBlockPresented = useCallback(async (blockId: string, displayOnly = false) => {
    const current = roomRef.current;
    const blk = current?.handout?.blocks.find(b => b.id === blockId);
    if (!current || current.status !== 'active' || !blk || document.visibilityState === 'hidden') return;
    const bank = blk.kind === 'question' && blk.questionRef.source === 'iqdb' && blk.status !== 'skipped';
    if (!bank && ((blk.kind !== 'explanation' && blk.kind !== 'mkx') ||
      (blk.status !== 'unpresented' && blk.readingState !== 'visible'))) return;
    const key = bank ? `${blockId}:${blk.questionRef.id}:${blk.questionRef.rev}` : `${blockId}:${displayOnly}`;
    if (presentSentRef.current.has(key)) return;
    presentSentRef.current.add(key);
    try {
      if (bank) {
        await api(`${roomApi(current.id)}/blocks/${encodeURIComponent(blockId)}/displayed`, {
          method: 'POST', body: { rev: current.rev },
        });
        return;
      }
      const next = await api<Classroom>(`${roomApi(current.id)}/handout-patch`, {
        method: 'POST',
        body: { requestId: requestId(), expectedRev: current.rev, operations: [{ op: 'present', targetBlockId: blockId, displayOnly }] },
      });
      if (next.id === current.id) applyRoom(next);
    } catch {
      presentSentRef.current.delete(key);
      reloadRoom();
    }
  }, [applyRoom, reloadRoom]);

  const unpresentedReadingKey = useMemo(
    () => room?.status === 'active'
      ? (room.handout?.blocks ?? []).filter(b => b.kind === 'question'
        ? b.questionRef.source === 'iqdb' && b.status !== 'skipped'
        : (b.kind === 'explanation' || b.kind === 'mkx') && b.status === 'unpresented')
        .map(b => b.id).join(',')
      : '',
    [room?.status, room?.handout?.blocks],
  );

  useEffect(() => {
    if (!unpresentedReadingKey || typeof IntersectionObserver === 'undefined') return;
    const elToId = new Map<Element, string>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const blockId = elToId.get(entry.target);
        if (!blockId) continue;
        const prevTimer = timers.get(blockId);
        if (entry.isIntersecting && entry.intersectionRatio >= 0.65) {
          if (!prevTimer) {
            timers.set(blockId, setTimeout(() => {
              timers.delete(blockId);
              void markReadingBlockPresented(blockId, true);
            }, 1800));
          }
        } else if (prevTimer) {
          clearTimeout(prevTimer);
          timers.delete(blockId);
        }
      }
    }, { threshold: [0.65] });
    for (const blockId of unpresentedReadingKey.split(',')) {
      const el = blockId ? document.getElementById(`handout-block-${blockId}`) : null;
      if (el) {
        elToId.set(el, blockId);
        observer.observe(el);
      }
    }
    return () => {
      observer.disconnect();
      for (const t of timers.values()) clearTimeout(t);
    };
  }, [markReadingBlockPresented, unpresentedReadingKey, room?.id, room?.rev]);

  const executeWrite = useCallback(async (op: ClassroomWrite): Promise<boolean> => {
    sending.current = true;
    pollSeq.current += 1;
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
        writeError: failure instanceof ApiError ? failure.message : '还不能确认这一步是否完成，可以再试一次。',
      });
      return false;
    } finally {
      sending.current = false;
      patchIo({ busy: false });
      reloadRoom();
    }
  }, [applyRoom, id, patchIo, reloadRoom]);

  const handleAction = useCallback(async (action: Action): Promise<boolean> => {
    const current = roomRef.current;
    if (!current || sending.current || io.pending) return false;
    return executeWrite({ path: `${roomApi(id)}/${action}`, body: { requestId: requestId(), expectedRev: current.rev } });
  }, [executeWrite, id, io.pending]);

  const handleHandoutUpdated = useCallback(() => reloadRoom(), [reloadRoom]);
  const handleFocusBlock = useCallback(
    (block: HandoutBlock, prefill?: string, options?: { readonly skipPresent?: boolean }) => {
      setFocus({
        blockId: block.id,
        prefill: prefill ? { key: handoutDraftKey(block, room?.handout), prompt: prefill } : undefined,
      });
      if (!options?.skipPresent) void markReadingBlockPresented(block.id);
    },
    [markReadingBlockPresented, room?.handout],
  );

  const focusedBlock = useMemo(
    () => room?.handout?.blocks.find(b => b.id === focus.blockId) ?? null, [room?.handout?.blocks, focus.blockId]
  );
  const nextReadingBlock = useMemo(
    () => room?.status === 'active'
      ? room.handout?.blocks.find(b => (b.kind === 'explanation' || b.kind === 'mkx') &&
        (b.status === 'unpresented' || b.readingState === 'visible')) : undefined,
    [room?.status, room?.handout?.blocks],
  );
  const hasUnansweredQuestions = Boolean(
    room && room.status !== 'archived' && !room.handout?.archivedSnapshot &&
    room.handout?.blocks.some(b => b.kind === 'question' && b.status !== 'answered' && b.status !== 'skipped'),
  );

  const allowCuriosityEcho = Boolean(
    room && room.status !== 'active' && !room.carePause && room.curiosityEcho,
  );
  useLayoutEffect(() => {
    if (typeof window === 'undefined') return;
    setClassroomCuriosityAllowed(id, allowCuriosityEcho);
    return () => {
      setClassroomCuriosityAllowed(id, null);
    };
  }, [id, allowCuriosityEcho]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    setDeskLensSpoilerShield(
      hasUnansweredQuestions
        ? { active: true, label: '还有随堂题没答', reason: '同伴侧栏只给提示，不直接透答案' }
        : { active: false },
    );
    return () => {
      setDeskLensSpoilerShield({ active: false });
    };
  }, [hasUnansweredQuestions]);

  if (!room) {
    return io.readError ? (
      <Banner tone="danger" action={<>
        <Button variant="tonal" size="sm" onClick={reloadRoom}>重新读取</Button>
        <Button variant="text" size="sm" href="/classroom">返回课堂</Button>
      </>}>{io.readError}</Banner>
    ) : <LoadingIndicator label="正在进入课堂…" />;
  }

  const waiting = waitingForLesson(room);
  const actionsDisabled = io.busy || Boolean(io.pending) || waiting;
  const pendingPreview = room.isDay1FirstLesson && waiting;
  const hasHandout = !pendingPreview && Boolean(room.handout?.blocks.length);
  const canPrint = !pendingPreview && !room.carePause && (hasHandout || room.steps.length > 0);
  const canAdvance = room.status === 'active' && Boolean(room.activeStepId);
  const emptyFailure = room.generation === 'failed' && room.status === 'active' && !room.steps.length &&
    !room.carePause && !room.adjustmentFailed && !hasHandout;

  return (
    <div className="classroom-room" data-v2={hasHandout || undefined}>
      <PageTitle title={<MathLabel text={room.topic} />}
        meta={`${CLASSROOM_STATUS_LABEL[room.status]} · ${room.minutes} 分钟${io.syncing ? ' · 同步中…' : ''}`}>
        <div className="classroom-title-actions">
          {nextReadingBlock && (
            <Button variant="tonal" size="sm" onClick={() => {
              handleFocusBlock(nextReadingBlock);
              document.getElementById(`handout-block-${nextReadingBlock.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }}>继续下一段讲解</Button>
          )}
          {canPrint && <Button variant="tonal" size="sm" icon={<Icon name="document" />} href={`${roomPath(room.id)}/print`}>打印讲义</Button>}
          {room.status !== 'archived' && (
            <Button variant="text" size="sm" disabled={actionsDisabled} onClick={() => void handleAction('archive')}>收课归档</Button>
          )}
        </div>
      </PageTitle>
      {io.writeError && (
        <Banner tone="danger" action={io.pending && !io.busy ? (
          <Button variant="tonal" size="sm" onClick={() => void executeWrite(io.pending!)}>重试</Button>
        ) : undefined}>{io.writeError}</Banner>
      )}
      {waiting && !hasHandout ? (
        <ClassroomGenerationProgress resetKey={room.id} onOpenAiActivity={onOpenAiActivity} />
      ) : emptyFailure ? (
        <Banner tone="amber" action={room.canRetryStart && !io.pending && (
          <Button variant="tonal" size="sm" disabled={actionsDisabled} onClick={() => void handleAction('reprepare-handout')}>
            在本课重新备讲义
          </Button>
        )}>
          {room.canRetryStart ? '首次备课失败。重试会保留本课题目、时长、学法与仍可用的材料。' : '备课结果暂时无法确认，请稍后刷新核对。'}
        </Banner>
      ) : hasHandout ? (
        <div className="classroom-split-layout" key={room.sessionId}>
          <ClassroomHandoutPane
            room={room} focusedBlockId={focus.blockId} onFocusBlock={handleFocusBlock}
            onRoomUpdated={applyRoom} onArchive={() => handleAction('archive')} archiving={io.busy}
          />
          <ClassroomCopilotPane
            room={room} focusedBlock={focusedBlock}
            prefillPrompt={focusedBlock && focus.prefill?.key === handoutDraftKey(focusedBlock, room.handout)
              ? focus.prefill.prompt : undefined}
            onClearPrefill={() => setFocus(prev => ({ ...prev, prefill: undefined }))}
            onClearFocus={() => setFocus({ blockId: null })}
            onHandoutUpdated={handleHandoutUpdated}
          />
        </div>
      ) : (
        <ClassroomLegacySteps
          key={room.sessionId} room={room}
          onAdvance={canAdvance ? () => void handleAction('advance') : undefined} actionDisabled={actionsDisabled}
        />
      )}
      {room.status !== 'active' && !room.carePause && room.curiosityEcho && (
        <CuriosityEcho key={room.curiosityEcho.noteId} echo={room.curiosityEcho} context={room.topic} />
      )}
    </div>
  );
}

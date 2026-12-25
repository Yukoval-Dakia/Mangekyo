import { subscribeDeletionWatermark } from './deletion-watermark';
import { useInteractionHistory } from './use-interaction-history';
import { useAbandonInteraction } from './use-abandon-interaction';
import type { InteractionReceipt } from './presentation/mkx/Interaction';
import { companionReferenceInvalidated, type TextbookAsk } from './shell/desk-lens-events';
import type { PacingWire } from './shell/dialogue-pacing';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  api, ApiError, formatLearnerError, remember, remembered, requestId, sessionEvents, sessionPath,
  type Session, type SessionEvent, type StudyAttachment,
} from './api';
import { saveOriginalAnswer, type AnswerPreview } from './original-answer';
import type { CurrentObject } from './current-record';
import type { McpGrant, Route } from './model-route';
import { editorDrafts } from './presentation/editor-draft';
import { mountBatches, mountQuery } from './presentation/mount-coverage.ts';
import { useMountPermissionsTracker } from './presentation/mount-permissions';
import {
  authorizeMounts, readSession, receiptSnapshot, refreshDraftBases, streamSnapshot,
  type ArtifactSnapshotV1, type MountedSession,
} from './presentation/session-artifacts';
import { safeParseJson } from './shared/safe-values';
import {
  applyDeltaChunk, parseActivityEvent, parseDeltaEvent, progressDeltaState, reconcileProgressText,
  upsertToolStep, type DeltaState, type LiveToolStep,
} from './stream-delta';
import { createSessionStream } from './ui/session-stream';

export type { LiveToolStep } from './stream-delta';
export const teachCompanionMarker = '[活动：我来教同伴]\n';

declare module './api' {
  interface Turn {
    interrupted?: boolean | undefined;
    interruptedReply?: string | null | undefined;
    failureKind?: Session['failureKind'] | undefined;
  }
}

type Operation = {
  kind: 'create' | 'answer'; path: string; body: Record<string, unknown>;
  sessionId?: string | undefined; label?: string | undefined; hasObject?: boolean | undefined;
};
type LiveState = {
  prompt?: SessionEvent['prompt'];
  liveFeynman?: SessionEvent['feynman'];
  streamingReply?: string | undefined; interruptedReply?: string | undefined; thinkingText?: string | undefined;
  liveToolSteps: readonly LiveToolStep[];
  progressLabel?: string | undefined; reconnecting: boolean;
};
type UiState = {
  cancelling: boolean; conflict: boolean; refreshingConflict: boolean; invalidated: boolean; busy: boolean;
  accountConflict: boolean; sendingAnswer?: string | undefined;
  problem?: { source: 'read' | 'write'; message: string; access?: 'workspace' | 'record' } | undefined;
};

const EMPTY_LIVE: LiveState = { liveToolSteps: [], reconnecting: false };
const CLEAR_STREAM: Partial<LiveState> = {
  prompt: undefined, liveFeynman: undefined,
  streamingReply: undefined, thinkingText: undefined, liveToolSteps: [], progressLabel: undefined,
};
const INITIAL_UI: UiState = {
  cancelling: false, conflict: false, refreshingConflict: false, invalidated: false, busy: false, accountConflict: false,
};
const PROGRESS_LABELS: Record<NonNullable<SessionEvent['phase']>, string> = {
  queued: '正在等待同伴…', thinking: '同伴正在处理你的问题…', reading: '同伴正在查看学习记录…',
  checking: '同伴正在核对这轮教学任务…', replying: '同伴正在回复…',
};
type SettledInteractionState = 'submitted' | 'skipped';
const POST_INTERACTION_LABELS: Readonly<Record<SettledInteractionState, string>> = {
  submitted: '同伴正在处理你的作答…',
  skipped: '同伴正在继续讲解…',
};
const INTERACTION_STEP_SUMMARY: Readonly<Record<SettledInteractionState, string>> = {
  submitted: '已提交作答',
  skipped: '已跳过追问',
};
const isAskLearnerStep = (step: Pick<LiveToolStep, 'name'>) => step.name === 'ask_learner';

function settleRunningAskSteps(
  steps: readonly LiveToolStep[],
  state?: SettledInteractionState,
): readonly LiveToolStep[] {
  const summary = state ? INTERACTION_STEP_SUMMARY[state] : undefined;
  let changed = false;
  const next = steps.map(step => {
    if (!isAskLearnerStep(step) || step.status !== 'running') return step;
    changed = true;
    return { ...step, status: 'done' as const, ...(summary ? { summary } : {}) };
  });
  return changed ? next : steps;
}

function mergeLiveToolStep(
  steps: readonly LiveToolStep[],
  next: LiveToolStep,
): readonly LiveToolStep[] {
  const existing = steps.find(item => item.id === next.id);
  if (existing && existing.status !== 'running' && next.status === 'running') return steps;
  if (
    existing && existing.status === 'done' && next.status === 'done' &&
    isAskLearnerStep(existing) && existing.summary
  ) {
    return upsertToolStep(steps, { ...next, summary: existing.summary });
  }
  return upsertToolStep(steps, next);
}
const WRITE_STATUS_ERR: Readonly<Record<number, string>> = {
  409: '请求与已有记录冲突，请核对后重新发送。',
  422: '这次对话使用原模型端点，请新建对话以使用当前端点。',
};
const TERMINAL_READ = new Set([401, 403, 404, 409]);
const REJECTED_WRITE = new Set([400, 401, 403, 404, 409, 413, 415, 422]);
const ASSESSMENT_DELAYS = [1000, 2000, 4000, 8000, 15000, 30000];
const hasTurn = (s: MountedSession | undefined, turnId: string) => Boolean(s?.turns.some(t => t.turnId === turnId));
const matchesSession = (s: Session, expectedId: string, caseId: string) => s.id === expectedId && s.caseId === caseId && Array.isArray(s.turns);

function nextProgressDelta(prev: DeltaState | undefined, turn: string, update: SessionEvent): DeltaState | undefined {
  if (update.message === undefined && update.phase !== undefined && update.phase !== 'replying') {
    return prev?.turnId === turn ? { ...prev, text: '' } : undefined;
  }
  if (prev?.turnId !== turn) return progressDeltaState(turn, update.message);
  return update.message === undefined ? prev : { ...prev, text: reconcileProgressText(prev, update.message) ?? prev.text };
}

function writeProblem(error: unknown, op: Operation): Pick<NonNullable<UiState['problem']>, 'message' | 'access'> {
  if (error instanceof ApiError) {
    if (op.hasObject && error.status === 403) {
      if (error.code === 'workspace_grant_required')
        return { access: 'workspace', message: '当前模型没有工作区访问权限。请核对授权，返回后再决定是否发送。' };
      if (error.code === 'current_record_unavailable')
        return { access: 'record', message: '请核对记录的教学用途与版本，重新选择记录或解除关联后再发送。' };
      return { message: '本轮暂时无法发送，请核对权限或解除关联。草稿已保留。' };
    }
    if (WRITE_STATUS_ERR[error.status]) return { message: WRITE_STATUS_ERR[error.status]! };
  }
  return { message: formatLearnerError(error, op.kind === 'create' ? '暂时无法开始对话，草稿已保留。' : '暂时无法发送这条作答，草稿已保留。') };
}

function createFrameBatcher(onFlush: (hasReply: boolean, thinking: string) => void) {
  let frameId: number | null = null;
  let hasReply = false;
  let thinking = '';
  const flush = () => {
    if (frameId !== null) return;
    frameId = requestAnimationFrame(() => {
      const r = hasReply;
      const t = thinking;
      frameId = null;
      hasReply = false;
      thinking = '';
      if (r || t) onFlush(r, t);
    });
  };
  return {
    pushReply() {
      hasReply = true;
      flush();
    },
    pushThinking(delta: string) {
      thinking += delta;
      flush();
    },
    cancel() {
      if (frameId !== null) cancelAnimationFrame(frameId);
      frameId = null;
      hasReply = false;
      thinking = '';
    },
  };
}

// A local invalidation cannot tell which replies share evidence. Only the session
// projection can restore them. Preserve turn keys and mount identities for drafts.
function protectHistory(session: MountedSession, affected: ReadonlySet<string | undefined>): MountedSession {
  const { interactionReceipts, attachment, currentObject, interruptedReply, ...rest } = session;
  const currentHidden = affected.has(session.currentTurnId ?? undefined);
  return {
    ...rest,
    ...(!affected.has(session.turns[0]?.turnId ?? session.currentTurnId ?? undefined) && attachment && { attachment }),
    ...(session.currentTurnId && !currentHidden && currentObject && { currentObject }),
    ...(!currentHidden && interruptedReply !== undefined && { interruptedReply }),
    interactionReceipts: interactionReceipts?.filter(r => !affected.has(r.turnId)) ?? [],
    mounts: session.mounts.filter(m => !affected.has(m.turnId)),
    turns: session.turns.map(t => {
      if (!affected.has(t.turnId)) return t;
      if (t.interrupted) {
        const { interruptedReply: _dropped, writes: _writes, backgroundUnderstanding: _bg, ...safe } = t;
        return safe;
      }
      if (t.action === 'reply_unavailable') return t;
      return {
        ...(t.turnId && { turnId: t.turnId }), action: 'reply_unavailable', model: '', rationale: '',
        message: '本轮依据待核对，旧回复已隐藏。', reads: [], evidenceIds: [],
      };
    }),
  };
}

export function useConversation(caseId: string, active: boolean, initialSession?: Session, persistDraft = true) {
  const [sessionId, setSessionId] = useState<string | null>(() => initialSession?.id ?? null);
  const [session, renderSession] = useState(() => initialSession && readSession(initialSession));
  const [protectedIds, setProtectedIds] = useState<ReadonlySet<string | undefined>>();
  const [checkedConnection, setCheckedConnection] = useState<symbol>();
  const [draft, setDraft] = useState<{ text: string; parentId: string }>();
  const [correction, setCorrection] = useState<AnswerPreview>();
  const [retryOperation, setRetryOperation] = useState<Operation>();
  const [refresh, setRefresh] = useState(0);
  const [ui, setUi] = useState<UiState>(INITIAL_UI);
  const [live, setLive] = useState<LiveState>(EMPTY_LIVE);
  const stateRef = useRef({ session, paused: false, reply: live.streamingReply });
  stateRef.current.paused = Boolean(retryOperation);
  stateRef.current.reply = live.streamingReply;
  const lastGrants = useRef<{ session: string; ids: ReadonlySet<string> }>(undefined);
  const inFlight = useRef(false);
  const reviewAccess = useRef<((affected?: ReadonlySet<string>) => void) | undefined>(undefined);
  const lastStream = useRef(active ? null : sessionId);
  const accessRevision = useRef(0);
  const readAssessment = useRef<(() => Promise<void>) | undefined>(undefined);
  const settledChecksRef = useRef<Map<string, { turnId: string; state: SettledInteractionState }>>(new Map());

  const isCheckSettled = (checkId: string, turnId?: string | null): boolean => {
    const local = settledChecksRef.current.get(checkId);
    if (local && (!turnId || local.turnId === turnId)) return true;
    const receipts = stateRef.current.session?.interactionReceipts;
    return Boolean(receipts?.some(r => r.checkId === checkId && (!turnId || r.turnId === turnId)));
  };
  const latestSettledStateForTurn = (turnId: string | null | undefined): SettledInteractionState | undefined => {
    if (!turnId) return undefined;
    let latest: SettledInteractionState | undefined;
    for (const entry of settledChecksRef.current.values()) {
      if (entry.turnId === turnId) latest = entry.state;
    }
    if (latest) return latest;
    const receipts = stateRef.current.session?.interactionReceipts;
    return receipts?.findLast(r => r.turnId === turnId)?.state;
  };

  const patchUi = (p: Partial<UiState>) => setUi(prev => ({ ...prev, ...p }));
  const patchLive = (p: Partial<LiveState>) => setLive(prev => ({ ...prev, ...p }));

  function invalidateReferences() {
    ++accessRevision.current;
    companionReferenceInvalidated.dispatch();
  }

  function setSession(value: MountedSession | undefined) {
    const previous = stateRef.current.session;
    const lostTurnPartial = Boolean(
      previous && value?.id === previous.id &&
      previous.turns.some(t =>
        t.interruptedReply && !value.turns.find(v => v.turnId === t.turnId)?.interruptedReply),
    );
    const lostPartial = Boolean(previous?.interruptedReply && value?.interruptedReply === null) || lostTurnPartial;
    if (previous && value?.id === previous.id && (lostPartial || previous.turns !== value.turns)) {
      const readable = new Set(value.turns.filter(t => t.action !== 'reply_unavailable').map(t => t.turnId));
      if (lostPartial || previous.turns.some(t => t.action !== 'reply_unavailable' && !readable.has(t.turnId))) {
        invalidateReferences();
      }
    }
    const prior = previous?.mounts;
    if (prior && prior !== value?.mounts) {
      const retained = new Set(value?.mounts);
      for (const mount of prior) if (!retained.has(mount)) editorDrafts.delete(mount);
    }
    stateRef.current.session = value;
    renderSession(value);
  }

  const knownIds = (id: string) => [...new Set([
    ...(stateRef.current.session?.id === id ? stateRef.current.session.mounts.map(m => m.mountId) : []),
    ...(lastGrants.current?.session === id ? lastGrants.current.ids : []),
  ])];

  const { permissions, seedHints, bind: bindMounts } = useMountPermissionsTracker(
    sessionId, active, knownIds, (watchedSession, removed, unknown, ids, unavailable) => {
      lastGrants.current = { session: watchedSession, ids };
      const latest = stateRef.current.session;
      if (!latest || latest.id !== watchedSession) return;
      if (removed.length || unknown.length) {
        const withdrawn = new Set([...latest.withdrawn, ...removed]);
        const uncertain = new Set([...latest.uncertain, ...unknown].filter(id => !withdrawn.has(id)));
        setSession({ ...latest, withdrawn, uncertain, mounts: latest.mounts.filter(m => !withdrawn.has(m.mountId)) });
      }
      // Only legacy/error frames lack a turn verdict. An empty list confirms that a removed figure alone didn't revoke text.
      if (unavailable === undefined) {
        if (removed.length || unknown.length) reviewAccess.current?.();
        return;
      }
      const denied = new Set(unavailable);
      const changed = latest.turns.flatMap(t =>
        t.turnId && denied.has(t.turnId) !== (t.action === 'reply_unavailable') ? [t.turnId] : []);
      if (changed.length) reviewAccess.current?.(new Set(changed));
    },
  );
  const connection = permissions?.connection;
  const projected = useMemo(() => session && protectedIds ? protectHistory(session, protectedIds) : session, [session, protectedIds]);
  const visibleSession = projected && {
    ...projected,
    mounts: projected.mounts.filter(m =>
      projected.id === sessionId && permissions?.ids.has(m.mountId) && !projected.uncertain.has(m.mountId) &&
      (!editorDrafts.has(m) || checkedConnection === connection),
    ),
  };

  function applySnapshot(sent: ArtifactSnapshotV1, input: unknown) {
    const latest = stateRef.current.session;
    if (!latest?.mounts.some(m => m.sessionId === sent.sessionId && m.turnId === sent.turnId && m.mountId === sent.mountId)) return;
    if (input === null) {
      if (latest.mounts.includes(sent)) setSession({ ...latest, uncertain: new Set([...latest.uncertain, sent.mountId]) });
    } else if (input === undefined) setRefresh(n => n + 1);
    else setSession(receiptSnapshot(latest, sent, input));
  }

  const uncertainKey = JSON.stringify([...(session?.uncertain ?? [])].sort());
  useEffect(() => {
    if (!permissions) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        const prior = stateRef.current.session;
        if (prior && prior.id === sessionId) {
          const ids = new Set(prior.uncertain);
          for (const m of prior.mounts) if (editorDrafts.has(m) && checkedConnection !== connection) ids.add(m.mountId);
          if (prior.status !== 'pending') {
            for (const id of permissions!.ids) if (!prior.withdrawn.has(id) && !prior.mounts.some(m => m.mountId === id)) ids.add(id);
          }
          for (const batch of mountBatches(ids)) {
            const read = await api<Session>(mountQuery(sessionPath(prior.id), batch), { signal: controller.signal });
            if (controller.signal.aborted) return;
            if (!matchesSession(read, prior.id, caseId)) throw new Error('Session identity mismatch');
            const latest = stateRef.current.session;
            if (latest?.id === read.id) setSession(refreshDraftBases(latest, prior, batch, readSession(read), permissions!.ids));
          }
        }
        if (!controller.signal.aborted) setCheckedConnection(connection);
      } catch {
        if (!controller.signal.aborted) patchUi({ problem: { source: 'read', message: '暂时无法核对作品版本，草稿保留在当前页面。请重试。' } });
      }
      if (!controller.signal.aborted && stateRef.current.session?.uncertain.size) timer = setTimeout(check, 15_000);
    }
    void check();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [permissions, connection, uncertainKey, session?.id, refresh]);

  const queuedSubmissions = JSON.stringify(
    visibleSession?.mounts.flatMap(m => m.assessment?.state === 'queued'
      ? [[m.turnId, m.mountId, m.assessment.submissionRef.id, m.assessment.submissionRef.rev]] : []) ?? [],
  );

  useEffect(() => {
    if (!sessionId) return;
    const protect = (affected?: ReadonlySet<string>) => {
      const current = stateRef.current.session;
      if (current?.id !== sessionId) return;
      invalidateReferences();
      // A truncated reply can be the only turn and is not included in turns.
      const ids = affected ?? [...current.turns.map(t => t.turnId), current.currentTurnId ?? undefined];
      setProtectedIds(previous => new Set([...(previous ?? []), ...ids]));
      if (current.status === 'ready') patchLive(CLEAR_STREAM);
    };

    // A closed lens still owns its DOM. Apply explicit invalidations but defer network reads until reopened.
    if (!active) return subscribeDeletionWatermark(() => protect(), true);
    const controller = new AbortController();
    const baseline = stateRef.current.session?.id === sessionId ? stateRef.current.session : undefined;
    let batch: { id: string; turn: string; order?: Map<string, number>; frame: SessionEvent } | undefined;
    let deltaState: DeltaState | undefined;
    let didHydrate = Boolean(baseline);
    let readNumber = 0;
    let reading = false;
    // Restarting the effect to retry a read doesn't invalidate independent turns.
    let missedUpdates = document.hidden;

    const frames = createFrameBatcher((hasReply, thinking) => {
      if (lifecycle.isClosed() || controller.signal.aborted) return;
      setLive(prev => {
        const base = prev.thinkingText ?? '';
        return {
          ...prev,
          ...(hasReply ? { streamingReply: deltaState?.text, progressLabel: PROGRESS_LABELS.replying } : {}),
          ...(thinking ? { thinkingText: base.length >= 32_000 ? base : (base + thinking).slice(0, 32_000) } : {}),
        };
      });
    });

    const settlePartial = (ready: boolean, fallback?: string): Partial<LiveState> => {
      const partial = ready ? undefined : fallback?.trim() || (deltaState?.text || stateRef.current.reply || '').trim() || undefined;
      return partial ? { interruptedReply: partial } : ready ? { interruptedReply: undefined } : {};
    };
    const settleTurn = (turn: SessionEvent['session'], fallback?: string) => settlePartial(
      turn.status === 'ready' || turn.interruptedReply !== undefined ||
      turn.failureKind === 'evidence' || turn.failureKind === 'workspace', fallback,
    );
    const clearReadProblem = () => setUi(prev => ({
      ...prev, refreshingConflict: false, invalidated: false,
      problem: prev.problem?.source === 'write' ? prev.problem : undefined,
    }));
    const invalidate = (status: number) => {
      invalidateReferences();
      const partialPatch = settlePartial(TERMINAL_READ.has(status));
      frames.cancel();
      if ([401, 403, 404].includes(status)) setSessionId(null);
      if (TERMINAL_READ.has(status)) setSession(undefined);
      patchLive({ ...CLEAR_STREAM, ...partialPatch, ...(TERMINAL_READ.has(status) && { reconnecting: false }) });
      patchUi({
        invalidated: status === 409,
        problem: { source: 'read', message: status === 409 ? '这次对话的依据已更新，请开始新对话。' : '暂时无法读取这次对话。' },
      });
    };
    const hydrateOnce = () => {
      if (didHydrate) return;
      didHydrate = true;
      void hydrate('stream');
    };
    const isPendingTurn = (turnId: string) => {
      const prev = stateRef.current.session;
      return Boolean(
        !lifecycle.isRetired(turnId) && prev?.id === sessionId && prev.status === 'pending' &&
        prev.currentTurnId === turnId && !hasTurn(prev, turnId),
      );
    };

    async function hydrate(mode: 'stream' | 'complete' | 'assessment' | 'access' | 'recheck', completed?: SessionEvent['session']) {
      if (mode === 'assessment' && reading) return;
      reading = true;
      const number = ++readNumber;
      const atRequest = stateRef.current.session;
      const requestedBatch = batch;
      const stale = () => controller.signal.aborted || number !== readNumber || (mode === 'stream' && lifecycle.isClosed());
      try {
        const hints = mountBatches(knownIds(sessionId!))[0] ?? [];
        const current = await api<Session>(mountQuery(sessionPath(sessionId!), hints), { signal: controller.signal, cache: 'no-store' });
        if (stale()) return;
        const latest = stateRef.current.session;
        if (completed && (completed.currentTurnId !== current.currentTurnId || completed.status !== current.status)) return invalidate(0);
        if (!matchesSession(current, sessionId!, caseId)) throw new Error('Session identity mismatch');
        if (
          (latest?.currentTurnId !== current.currentTurnId && hasTurn(latest, current.currentTurnId!)) ||
          (latest !== atRequest && latest?.currentTurnId !== current.currentTurnId) ||
          (latest?.currentTurnId === current.currentTurnId && latest?.status === 'ready' && current.status === 'pending')
        ) return;
        if (batch?.order && requestedBatch !== batch && current.status === 'pending' && current.currentTurnId === batch.turn) delete current.artifacts;
        setSession(readSession(current, latest, atRequest, new Set(hints)));
        setProtectedIds(undefined);
        clearReadProblem();
        if (current.status !== 'pending') {
          const partialPatch = settleTurn(current);
          deltaState = undefined;
          batch = undefined;
          patchLive({ ...CLEAR_STREAM, ...partialPatch, reconnecting: false });
          if (current.currentTurnId) lifecycle.retire(current.currentTurnId);
        } else if (mode === 'complete') patchLive(CLEAR_STREAM);
      } catch (error) {
        if (stale()) return;
        const status = error instanceof ApiError ? error.status : 0;
        if ((mode === 'access' || mode === 'recheck') && !TERMINAL_READ.has(status)) {
          patchUi({ problem: { source: 'read', message: '暂时无法核对对话依据，请重试。' } });
        } else if (mode === 'complete' || TERMINAL_READ.has(status)) {
          if (TERMINAL_READ.has(status)) lifecycle.terminate();
          invalidate(status);
        }
      } finally { if (number === readNumber) reading = false; }
    }
    readAssessment.current = () => hydrate('assessment');

    // Explicit invalidations hide evidence immediately. Routine focus does not unmount a still-authorized reply.
    const review = (affected?: ReadonlySet<string> | 'recheck') => {
      const current = stateRef.current.session;
      if (current?.id !== sessionId || controller.signal.aborted) return;
      if (!current.turns.length && current.status !== 'failed' && current.status !== 'unknown') return;
      if (affected !== 'recheck') protect(affected);
      void hydrate(affected === 'recheck' ? 'recheck' : 'access');
    };
    reviewAccess.current = review;
    const unsubscribe = subscribeDeletionWatermark(() => review(), true);
    const refocus = () => { if (!document.hidden && !reading) review('recheck'); };
    window.addEventListener('focus', refocus);

    function receive(event: MessageEvent<string>): SessionEvent | undefined {
      if (stateRef.current.paused) return;
      const update = safeParseJson<SessionEvent>(event.data);
      if (
        !update || lifecycle.isClosed() || controller.signal.aborted || update.session?.id !== sessionId ||
        update.session.caseId !== caseId || typeof update.session.currentTurnId !== 'string' ||
        (update.message !== undefined && typeof update.message !== 'string')
      ) return;
      clearReadProblem();
      setLive(prev => (prev.reconnecting ? { ...prev, reconnecting: false } : prev));
      return update;
    }

    let seeded: ReturnType<typeof seedHints> | undefined;
    const lifecycle = createSessionStream({
      open: () => {
        if (missedUpdates) review();
        else if (lastStream.current === sessionId) review('recheck');
        missedUpdates = false;
        lastStream.current = sessionId;
        seeded = seedHints(sessionId!);
        return sessionEvents(sessionId!, seeded.hints, { includeMounts: true });
      },
      reconnectDelayMs: 1000,
      attach(stream, listen) {
        const { knownIds: seedKnown, covered } = seeded!;
        const unbindMounts = bindMounts(stream, sessionId!, covered, seedKnown);
        const commitMounts = (next: MountedSession) =>
          setSession(batch?.order ? authorizeMounts(next, batch.turn, batch.order, batch.frame, covered) : next);
        const on = (type: string, fn: (e: MessageEvent<string>) => void, liveOnly = true) =>
          listen(type, e => { if (!(liveOnly && stateRef.current.paused)) fn(e); });
        on('delta', e => {
          const chunk = parseDeltaEvent(e.data);
          if (!chunk || !isPendingTurn(chunk.turnId)) return;
          const next = applyDeltaChunk(deltaState, chunk, stateRef.current.session!.currentTurnId!);
          if (next === deltaState) return;
          deltaState = next;
          setLive(prev => {
            const hasRunningAsk = !prev.prompt &&
              prev.liveToolSteps.some(s => isAskLearnerStep(s) && s.status === 'running');
            const nextSteps = hasRunningAsk
              ? settleRunningAskSteps(prev.liveToolSteps, latestSettledStateForTurn(chunk.turnId))
              : prev.liveToolSteps;
            if (!prev.reconnecting && nextSteps === prev.liveToolSteps) return prev;
            return { ...prev, reconnecting: false, liveToolSteps: nextSteps };
          });
          frames.pushReply();
          hydrateOnce();
        });
        on('activity', e => {
          const item = parseActivityEvent(e.data);
          if (!item || !isPendingTurn(item.turnId)) return;
          if (item.kind === 'thinking') frames.pushThinking(item.delta);
          else if (item.kind === 'tool') {
            setLive(prev => ({ ...prev, liveToolSteps: mergeLiveToolStep(prev.liveToolSteps, item.step) }));
          }
          hydrateOnce();
        });
        on('interaction_prompt', e => {
          const event = receive(e);
          if (event?.prompt && event.session.status === 'pending' && batch?.turn === event.session.currentTurnId &&
              batch?.id === e.lastEventId && !lifecycle.isRetired(event.session.currentTurnId!) &&
              !isCheckSettled(event.prompt.checkId, event.session.currentTurnId)) {
            frames.cancel();
            deltaState = undefined;
            patchLive({ prompt: event.prompt, streamingReply: undefined });
          }
        }, false);
        on('progress', e => {
          const update = receive(e);
          if (!update || update.session.status !== 'pending') return;
          const previous = stateRef.current.session;
          const turn = update.session.currentTurnId!;
          if (lifecycle.isRetired(turn) || hasTurn(previous, turn) ||
              (previous?.currentTurnId === turn && previous.status !== 'pending')) return;
          const sameTurn = previous?.currentTurnId === turn;
          if (previous?.currentTurnId && !sameTurn) {
            frames.cancel();
            lifecycle.retire(previous.currentTurnId);
            patchLive({ thinkingText: undefined, liveToolSteps: [] });
          }
          const ids = update.authorizedMountIds;
          patchLive({ prompt: undefined });
          batch = { id: e.lastEventId, turn, frame: update };
          if (ids !== undefined) {
            batch.order = new Map(Array.isArray(ids) && ids.every(id => typeof id === 'string') ? ids.map((id, i) => [id, i]) : []);
            for (const id of batch.order.keys()) covered.add(id);
          }
          const next = { ...previous, ...update.session };
          delete next.interruptedReply;
          delete next.failureKind;
          delete next.error;
          if (previous?.currentTurnId !== next.currentTurnId) delete next.currentObject;
          commitMounts({
            ...next, turns: previous?.turns ?? [],
            uncertain: previous?.uncertain ?? new Set<string>(), withdrawn: previous?.withdrawn ?? new Set(),
            mounts: previous?.mounts.filter(m => m.turnId === turn || hasTurn(previous, m.turnId)) ?? [],
          });
          deltaState = nextProgressDelta(deltaState, turn, update);
          const settledInteraction = sameTurn ? latestSettledStateForTurn(turn) : undefined;
          const nextProgressLabel = update.phase
            ? (update.phase === 'queued' && settledInteraction
                ? POST_INTERACTION_LABELS[settledInteraction]
                : PROGRESS_LABELS[update.phase])
            : (settledInteraction ? POST_INTERACTION_LABELS[settledInteraction] : undefined);
          patchLive({ progressLabel: nextProgressLabel, streamingReply: deltaState?.text || undefined });
          hydrateOnce();
        }, false);
        on('artifact-snapshot', e => {
          const input = safeParseJson<unknown>(e.data);
          const latest = stateRef.current.session;
          if (input === null || !batch || e.lastEventId !== batch.id || batch.turn !== latest?.currentTurnId) return;
          const next = streamSnapshot(latest, input, batch.order);
          if (next && next !== latest) commitMounts(next);
        });
        on('complete', e => {
          const update = receive(e);
          if (!update) return;
          const current = stateRef.current.session;
          const withdrawing = current?.currentTurnId === update.session.currentTurnId &&
            current?.interruptedReply && update.session.interruptedReply === null;
          if (lifecycle.isRetired(update.session.currentTurnId!) && !withdrawing) return;
          lifecycle.retire(update.session.currentTurnId!);
          batch = undefined;
          const partialPatch = settleTurn(update.session, update.message);
          frames.cancel();
          deltaState = undefined;
          const unchanged = !withdrawing &&
            baseline?.currentTurnId === update.session.currentTurnId && baseline?.status === update.session.status &&
            baseline?.interruptedReply === update.session.interruptedReply;
          if (unchanged) return patchLive({ ...CLEAR_STREAM, ...partialPatch });
          if (current && current.status !== 'ready' && current.currentTurnId === update.session.currentTurnId &&
              (update.session.status === 'failed' || update.session.status === 'unknown')) {
            setSession({ ...current, status: update.session.status,
              ...(update.session.failureKind && { failureKind: update.session.failureKind }),
              ...(update.session.interruptedReply !== undefined && { interruptedReply: update.session.interruptedReply }) });
          }
          patchLive({ ...CLEAR_STREAM, ...partialPatch, streamingReply: update.message, liveFeynman: update.feynman });
          void hydrate('complete', update.session);
        }, false);
        on('session-error', e => {
          const parsed = safeParseJson<{ status: number }>(e.data);
          if (!parsed) return;
          lifecycle.terminate();
          ++readNumber;
          invalidate(parsed.status);
        }, false);
        return () => {
          frames.cancel();
          missedUpdates = document.hidden;
          unbindMounts();
        };
      },
      onTransportError(_stream, serverClosed) {
        missedUpdates = true;
        batch = undefined;
        patchLive({ reconnecting: true, ...(deltaState?.text ? { streamingReply: deltaState.text } : {}) });
        if (serverClosed && stateRef.current.session?.status === 'pending') void hydrate('complete');
      },
    });

    lifecycle.start();
    if (refresh && !reading) void hydrate('stream');
    const poll = setInterval(() => {
      if (!lifecycle.isClosed() && !controller.signal.aborted && !reading && !stateRef.current.paused &&
        stateRef.current.session?.id === sessionId && stateRef.current.session.status === 'pending') void hydrate('stream');
    }, 12_000);
    return () => {
      unsubscribe();
      window.removeEventListener('focus', refocus);
      reviewAccess.current = undefined;
      lifecycle.dispose();
      controller.abort();
      clearInterval(poll);
      readAssessment.current = undefined;
    };
  }, [active, bindMounts, caseId, refresh, seedHints, sessionId]);

  const promptTurn = session?.id === sessionId && session?.status === 'pending' ? session.currentTurnId : undefined;
  const rawInteractions = useInteractionHistory(sessionId, promptTurn, projected, live.prompt);
  const finishInteraction = (receipt: InteractionReceipt) => {
    const checkId = receipt.prompt.checkId;
    const turnId = promptTurn ?? stateRef.current.session?.currentTurnId;
    if (turnId) settledChecksRef.current.set(checkId, { turnId, state: receipt.state });
    rawInteractions.finish(receipt);
    setLive(prev => ({
      ...prev,
      ...(prev.prompt?.checkId === checkId ? { prompt: undefined } : {}),
      liveToolSteps: settleRunningAskSteps(prev.liveToolSteps, receipt.state),
      progressLabel: POST_INTERACTION_LABELS[receipt.state],
    }));
  };
  const interactions = { ...rawInteractions, finish: finishInteraction };
  useAbandonInteraction(
    active && caseId === 'companion' ? sessionId : null,
    interactions.prompt ? promptTurn : undefined,
  );

  useEffect(() => {
    settledChecksRef.current.clear();
    setLive(EMPTY_LIVE);
  }, [sessionId]);
  useEffect(() => {
    if (!active || ui.busy || retryOperation || queuedSubmissions === '[]') return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = (i: number) => {
      if (cancelled || i >= ASSESSMENT_DELAYS.length) return;
      timer = setTimeout(async () => {
        await readAssessment.current?.();
        schedule(i + 1);
      }, ASSESSMENT_DELAYS[i]);
    };
    schedule(0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [active, ui.busy, retryOperation, sessionId, queuedSubmissions]);

  const draftStorageKey = sessionId && persistDraft ? `draft:session:${sessionId}` : null;
  useEffect(() => {
    if (!draftStorageKey || !session?.currentTurnId) return;
    const saved = remembered(draftStorageKey);
    if (saved) setDraft(prev => (prev?.text ? prev : { text: saved, parentId: session.currentTurnId! }));
  }, [draftStorageKey, session?.currentTurnId]);

  async function perform(op: Operation): Promise<boolean> {
    if (inFlight.current) return false;
    inFlight.current = true;
    const revision = accessRevision.current;
    setLive(prev => ({ ...EMPTY_LIVE, interruptedReply: prev.interruptedReply }));
    patchUi({ busy: true, conflict: false, problem: undefined, sendingAnswer: op.label });
    try {
      setCorrection(undefined);
      const result = await api<Session | AnswerPreview>(op.path, { method: 'POST', body: op.body });
      if ('kind' in result && result.kind === 'intake-correction') {
        setRetryOperation(undefined);
        setCorrection(result);
        return false;
      }
      if (!('caseId' in result)) throw new Error('Session response missing');
      if (result.caseId !== caseId || (op.sessionId && result.id !== op.sessionId)) throw new Error('Session identity mismatch');
      remember(`draft:session:${result.id}`, null);
      patchLive({ interruptedReply: undefined });
      setSessionId(result.id);
      if (op.sessionId && revision !== accessRevision.current) reviewAccess.current?.();
      else {
        setProtectedIds(undefined);
        setSession(readSession(result, stateRef.current.session));
      }
      patchUi({ refreshingConflict: false, invalidated: false });
      setDraft(undefined);
      setRetryOperation(undefined);
      return true;
    } catch (error) {
      const apiErr = error instanceof ApiError ? error : null;
      if (apiErr?.status === 409 && apiErr.code === 'provider_account_confirmation_required') {
        patchUi({ accountConflict: true });
        setRetryOperation(undefined);
        return false;
      }
      if (op.kind === 'answer' && apiErr?.status === 409) {
        setRetryOperation(undefined);
        patchUi({ conflict: true, refreshingConflict: true });
        setRefresh(n => n + 1);
        return false;
      }
      setRetryOperation(apiErr && REJECTED_WRITE.has(apiErr.status) ? undefined : op);
      patchUi({ problem: { source: 'write', ...writeProblem(error, op) } });
      return false;
    } finally {
      inFlight.current = false;
      patchUi({ busy: false, sendingAnswer: undefined });
    }
  }

  function start(
    question?: string, attachment?: StudyAttachment, mcpGrants?: McpGrant[], route?: Route,
    currentObject?: CurrentObject, allowBackgroundUnderstanding?: boolean, pacing?: PacingWire,
    textbookAsk?: TextbookAsk & { purpose: 'learning'; question?: string },
  ): Promise<boolean> {
    if (inFlight.current || retryOperation) return Promise.resolve(false);
    patchUi({ accountConflict: false });
    const text = question?.trim();
    return perform({
      kind: 'create', path: '/sessions', label: text, hasObject: Boolean(currentObject),
      body: {
        caseId, requestId: requestId(), allowBackgroundUnderstanding, currentObject, route, mcpGrants,
        ...(textbookAsk && { textbookAsk }),
        ...(pacing && { pacing }), ...(text ? { question: text } : {}), ...(attachment ? { attachment } : {}),
      },
    });
  }

  function send(
    mcpGrants?: McpGrant[], route?: Route, currentObject?: CurrentObject,
    allowBackgroundUnderstanding?: boolean, overrideAnswer?: string, pacing?: PacingWire,
    textbookAsk?: TextbookAsk & { purpose: 'learning'; question?: string },
  ): Promise<boolean> {
    const hasOverride = typeof overrideAnswer === 'string';
    const answer = (hasOverride ? overrideAnswer : draft?.text)?.trim();
    const parentId = session?.currentTurnId;
    const canFollowUp = session && (interactions.prompt ||
      session.status === 'ready' || session.status === 'failed' || session.status === 'unknown');
    if (!canFollowUp || !answer || !parentId || (!hasOverride && draft?.parentId !== parentId) || retryOperation || ui.accountConflict) {
      return Promise.resolve(false);
    }
    return perform({
      kind: 'answer', path: `${sessionPath(session.id)}/answers`, sessionId: session.id, label: answer, hasObject: Boolean(currentObject),
      body: {
        requestId: requestId(), parentId, answer, allowBackgroundUnderstanding, currentObject, route, mcpGrants,
        ...(textbookAsk && { textbookAsk }),
        ...(pacing && { pacing }),
      },
    });
  }

  async function cancel(): Promise<boolean> {
    const activeId = stateRef.current.session?.id ?? sessionId;
    if (!activeId || ui.cancelling) return false;
    const revision = accessRevision.current;
    patchUi({ cancelling: true });
    try {
      const res = await api<{ cancelled: boolean; session: Session }>(`${sessionPath(activeId)}/cancel`, { method: 'POST' });
      if (revision !== accessRevision.current) {
        reviewAccess.current?.();
        return res.cancelled;
      }
      if (res.session) setSession(readSession(res.session, stateRef.current.session));
      const partial = stateRef.current.reply?.trim();
      const keepPartial = res.session?.status !== 'ready' && res.session?.interruptedReply === undefined;
      patchLive({ ...CLEAR_STREAM, interruptedReply: keepPartial ? partial : undefined });
      return res.cancelled;
    } catch (error) {
      patchUi({ problem: { source: 'write', message: formatLearnerError(error, '暂时无法停止生成，请稍后再试。') } });
      return false;
    } finally { patchUi({ cancelling: false }); }
  }

  async function confirmOriginalAnswer() {
    if (!correction || !('proposal' in correction) || inFlight.current || ui.invalidated) return false;
    const { materialId, number, edit } = correction.proposal;
    inFlight.current = true;
    patchUi({ busy: true, problem: undefined });
    try {
      const updated = await saveOriginalAnswer(materialId, edit);
      const card = updated.questionCards?.find(item => item.draftId === edit.draftId);
      if (updated.id !== materialId || updated.revision !== edit.expectedRev + 1 ||
          !card?.studentAnswer.learnerCorrected || card.studentAnswer.text !== edit.text) {
        setCorrection({ kind: 'intake-correction', message: '题卡已变化，请打开原卷核对最新记录。' });
        return false;
      }
      setCorrection({ kind: 'intake-correction', message: `第 ${number} 题原答已更正为 ${edit.text}。旧记录已保留。` });
      return true;
    } catch (error) {
      if (error instanceof ApiError && REJECTED_WRITE.has(error.status)) {
        setCorrection({ kind: 'intake-correction', message: '原卷或授权已变化，请重新核对后再确认。' });
      } else {
        patchUi({ problem: { source: 'write', message: '尚未确认保存结果，请重试这次更正。' } });
      }
      return false;
    } finally {
      inFlight.current = false;
      patchUi({ busy: false });
    }
  }

  function editDraft(text: string) {
    if (!session?.currentTurnId) return;
    setDraft({ text, parentId: session.currentTurnId });
    if (draftStorageKey) remember(draftStorageKey, text || null);
    patchUi({ conflict: false });
  }

  function retry() {
    if (retryOperation) void perform(retryOperation);
    else if (ui.problem?.source === 'write' && !sessionId) void start();
    else {
      patchUi({ problem: undefined });
      setRefresh(n => n + 1);
    }
  }

  return {
    ...ui, ...live, sessionId, session: visibleSession, applySnapshot,
    interactions, prompt: interactions.prompt,
    correction, confirmOriginalAnswer, dismissCorrection: () => setCorrection(undefined),
    draft: draft?.text ?? '', outdatedDraft: Boolean(draft?.text.trim() && draft.parentId !== session?.currentTurnId),
    interruptedReply: protectedIds?.has(session?.currentTurnId ?? undefined)
      ? undefined : live.interruptedReply ?? visibleSession?.interruptedReply ?? undefined,
    editDraft, clearInterruptedReply: () => patchLive({ interruptedReply: '' }),
    retryOperation, reload: () => setRefresh(n => n + 1), start, send, cancel, retry,
  };
}

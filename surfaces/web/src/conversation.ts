import { useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  api, ApiError, formatLearnerError, remember, remembered, requestId, sessionEvents, sessionPath,
  type Session, type SessionEvent, type StudyAttachment,
} from './api';
import type { CurrentObject } from './current-record';
import type { McpGrant, Route } from './model-route';
import { editorDrafts } from './presentation/editor-draft';
import { mountBatches, mountQuery } from './presentation/mount-coverage.ts';
import { useMountPermissionsTracker } from './presentation/mount-permissions';
import {
  authorizeMounts, readSession, receiptSnapshot, refreshDraftBases, streamSnapshot,
  type ArtifactSnapshotV1, type MountedSession,
} from './presentation/session-artifacts';
import {
  applyDeltaChunk, parseActivityEvent, parseDeltaEvent, progressDeltaState, reconcileProgressText,
  upsertArtifactPreview,
  upsertToolStep, type DeltaState,
  type LiveArtifactPreview, type LiveToolStep,
} from './stream-delta';

export type { LiveArtifactPreview, LiveToolStep } from './stream-delta';
export const teachCompanionMarker = '[活动：我来教同伴]\n';

type Operation = { allowBackgroundUnderstanding?: boolean | undefined; currentObject?: CurrentObject | undefined } & (
  | { kind: 'create'; route?: Route | undefined; mcpGrants?: McpGrant[] | undefined; requestId: string; question?: string; attachment?: StudyAttachment;
    }
  | { kind: 'answer'; route?: Route | undefined; mcpGrants?: McpGrant[] | undefined; requestId: string; sessionId: string; parentId: string; answer: string;
    }
);
type LiveState = {
  streamingReply?: string | undefined; interruptedReply?: string | undefined; thinkingText?: string | undefined;
  liveToolSteps: readonly LiveToolStep[];
  liveArtifactPreviews: readonly LiveArtifactPreview[]; progressLabel?: string | undefined; reconnecting: boolean;
};
type UiState = {
  cancelling: boolean; conflict: boolean; refreshingConflict: boolean; invalidated: boolean;
  busy: boolean; accountConflict: boolean; sendingAnswer?: string | undefined;
  problem?: { source: 'read' | 'write'; message: string } | undefined;
};

const EMPTY_LIVE: LiveState = { liveToolSteps: [], liveArtifactPreviews: [], reconnecting: false };
const CLEAR_STREAM: Partial<LiveState> = { streamingReply: undefined, thinkingText: undefined, liveToolSteps: [],
  liveArtifactPreviews: [],
  progressLabel: undefined,
};
const INITIAL_UI: UiState = {
  cancelling: false, conflict: false, refreshingConflict: false, invalidated: false, busy: false, accountConflict: false,
};
const PROGRESS_LABELS: Record<NonNullable<SessionEvent['phase']>, string> = {
  queued: '正在等待同伴…', thinking: '同伴正在处理你的问题…', reading: '同伴正在查看学习记录…',
  checking: '同伴正在核对这轮教学任务…', replying: '同伴正在回复…',
};
const TERMINAL_READ = new Set([401, 403, 404, 409]);
const REJECTED_WRITE = new Set([400, 401, 403, 404, 409, 413, 415, 422]);
const ASSESSMENT_DELAYS = [1000, 2000, 4000, 8000, 15000, 30000];

function parseJson<T>(raw: string): T | undefined {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function nextProgressDelta(prev: DeltaState | undefined, turn: string, update: SessionEvent): DeltaState | undefined {
  if (update.message === undefined && update.phase !== undefined && update.phase !== 'replying') {
    return prev?.turnId === turn ? { ...prev, text: '' } : undefined;
  }
  if (prev?.turnId !== turn) return progressDeltaState(turn, update.message);
  if (update.message === undefined) return prev;
  return { ...prev, text: reconcileProgressText(prev, update.message) ?? prev.text };
}

function writeErrorMessage(error: unknown, operation: Operation): string {
  if (error instanceof ApiError) {
    if (operation.currentObject && error.status === 403) {
      return (
        '这条记录当前无法用于教学。可解除关联后继续。' +
        '要使用这条记录，请在「我 → 控制与隐私 → 学习记录授权」或「学习设置 → 模型配置」检查授权，再从记录重新提问。'
      );
    }
    if (error.status === 409) return '请求与已有记录冲突，请核对后重新发送。';
    if (error.status === 422) return '这次对话使用原模型端点，请新建对话以使用当前端点。';
  }
  return formatLearnerError(error, operation.kind === 'create' ? '暂时无法开始对话，草稿已保留。' : '暂时无法发送这条作答，草稿已保留。');
}

export function useConversation(caseId: string, active: boolean, initialSession?: Session, restore = true) {
  const sessionKey = `session:${caseId}`;
  const createKey = `create:${caseId}`;
  const [sessionId, setSessionId] = useState(() => initialSession?.id ?? (restore ? remembered(sessionKey) : null));
  const [session, renderSession] = useState(() => initialSession && readSession(initialSession));
  const [checkedConnection, setCheckedConnection] = useState<symbol>();
  const [draft, setDraft] = useState<{ text: string; parentId: string }>();
  const [retryOperation, setRetryOperation] = useState<Operation>();
  const [refresh, setRefresh] = useState(0);
  const [ui, setUi] = useState<UiState>(INITIAL_UI);
  const [live, setLive] = useState<LiveState>(EMPTY_LIVE);

  const sessionRef = useRef(session);
  const lastGrants = useRef<{ session: string; ids: ReadonlySet<string> }>(undefined);
  const inFlight = useRef(false);
  const replyRef = useRef<string | undefined>(undefined);
  replyRef.current = live.streamingReply;
  const readAssessment = useRef<(() => Promise<void>) | undefined>(undefined);
  const pausedRef = useRef(false);
  pausedRef.current = Boolean(retryOperation);

  const patchUi = (p: Partial<UiState>) => setUi(prev => ({ ...prev, ...p }));
  const patchLive = (p: Partial<LiveState>) => setLive(prev => ({ ...prev, ...p }));

  function setSession(value: MountedSession | undefined) {
    const prior = sessionRef.current?.mounts;
    if (prior && prior !== value?.mounts) {
      const retained = new Set(value?.mounts);
      for (const mount of prior) {
        if (!retained.has(mount)) editorDrafts.delete(mount);
      }
    }
    sessionRef.current = value;
    renderSession(value);
  }

  const knownIds = (id: string) => [...new Set([
    ...(sessionRef.current?.id === id ? sessionRef.current.mounts.map(m => m.mountId) : []),
    ...(lastGrants.current?.session === id ? lastGrants.current.ids : []),
  ]),
  ];

  const { permissions, seedHints, bind: bindMounts,
  } = useMountPermissionsTracker(
    sessionId, active, knownIds,
    (watchedSession, removed, unknown, ids) => {
      lastGrants.current = { session: watchedSession, ids };
      const latest = sessionRef.current;
      if (!latest || latest.id !== watchedSession || (!removed.length && !unknown.length)) return;
      const withdrawn = new Set([...latest.withdrawn, ...removed]);
      const uncertain = new Set([...latest.uncertain, ...unknown].filter(id => !withdrawn.has(id)));
      setSession({ ...latest, withdrawn, uncertain, mounts: latest.mounts.filter(m => !withdrawn.has(m.mountId)) });
    });

  const connection = permissions?.connection;
  const visibleSession = session && {
    ...session,
    mounts: session.mounts.filter(m =>
      session.id === sessionId && permissions?.ids.has(m.mountId) && !session.uncertain.has(m.mountId) &&
      (!editorDrafts.has(m) || checkedConnection === connection),
    ),
  };

  function applySnapshot(sent: ArtifactSnapshotV1, input: unknown) {
    const latest = sessionRef.current;
    if (!latest?.mounts.some(m => m.sessionId === sent.sessionId && m.turnId === sent.turnId && m.mountId === sent.mountId)) return;
    if (input === null) {
      if (latest.mounts.includes(sent)) setSession({ ...latest, uncertain: new Set([...latest.uncertain, sent.mountId]) });
    } else if (input === undefined) {
      setRefresh(n => n + 1);
    } else {
      setSession(receiptSnapshot(latest, sent, input));
    }
  }

  const uncertainKey = JSON.stringify([...(session?.uncertain ?? [])].sort());
  const checkDraftBases = useEffectEvent(async (signal: AbortSignal) => {
    const prior = sessionRef.current;
    if (!prior || prior.id !== sessionId || !permissions) return;
    const ids = new Set(prior.uncertain);
    for (const m of prior.mounts) {
      if (editorDrafts.has(m) && checkedConnection !== connection) ids.add(m.mountId);
    }
    if (prior.status !== 'pending') {
      for (const id of permissions.ids) {
        if (!prior.withdrawn.has(id) && !prior.mounts.some(m => m.mountId === id)) ids.add(id);
      }
    }
    for (const batch of mountBatches(ids)) {
      const read = await api<Session>(mountQuery(sessionPath(prior.id), batch), { signal });
      if (signal.aborted) return;
      if (read.id !== prior.id || read.caseId !== caseId || !Array.isArray(read.turns)) throw new Error('Session identity mismatch');
      const latest = sessionRef.current;
      if (latest?.id === read.id) setSession(refreshDraftBases(latest, prior, batch, readSession(read), permissions.ids));
    }
  });

  useEffect(() => {
    if (!permissions) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        await checkDraftBases(controller.signal);
        if (!controller.signal.aborted) setCheckedConnection(connection);
      } catch {
        if (!controller.signal.aborted) patchUi({ problem: { source: 'read', message: '暂时无法核对作品版本，草稿保留在当前页面。请重试。' } });
      }
      if (!controller.signal.aborted && sessionRef.current?.uncertain.size) timer = setTimeout(check, 15000);
    }
    void check();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [permissions, connection, uncertainKey, session?.id, refresh]);

  const queuedSubmissions = JSON.stringify(
    visibleSession?.mounts.flatMap(m => m.assessment?.state === 'queued'
      ? [[m.turnId, m.mountId, m.assessment.submissionRef.id, m.assessment.submissionRef.rev]] : [],
    ) ?? [],
  );

  useEffect(() => {
    if (!active || !sessionId) return;
    const controller = new AbortController();
    let source: EventSource | undefined;
    let unbindMounts: (() => void) | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    const baseline = sessionRef.current?.id === sessionId ? sessionRef.current : undefined;
    let batch: { id: string; turn: string; order?: Map<string, number>; frame: SessionEvent } | undefined;
    const retiredTurns = new Set<string>();
    let deltaState: DeltaState | undefined;
    let terminal = false;
    let didHydrate = Boolean(baseline);
    let readNumber = 0;
    let reading = false;
    let rafId: number | null = null;
    let hasQueuedReply = false;
    let queuedReply: string | undefined;
    let queuedThinking = '';

    const cancelFrame = () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = null;
      hasQueuedReply = false;
      queuedThinking = '';
    };
    const disconnect = () => {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      cancelFrame();
      unbindMounts?.();
      unbindMounts = undefined;
      source?.close();
      source = undefined;
    };
    const settlePartial = (ready: boolean, fallback?: string): Partial<LiveState> => {
      const partial = ready ? undefined : fallback?.trim() || (deltaState?.text || queuedReply || replyRef.current || '').trim() || undefined;
      queuedReply = undefined;
      return partial ? { interruptedReply: partial } : ready ? { interruptedReply: undefined } : {};
    };
    const scheduleFlush = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        const applyReply = hasQueuedReply;
        const replyText = queuedReply;
        const chunk = queuedThinking;
        hasQueuedReply = false;
        queuedThinking = '';
        if (terminal || controller.signal.aborted || (!applyReply && !chunk)) return;
        setLive(prev => {
          const base = prev.thinkingText ?? '';
          return {
            ...prev,
            ...(applyReply ? { streamingReply: replyText, progressLabel: PROGRESS_LABELS.replying } : {}),
            ...(chunk ? { thinkingText: base.length >= 32_000 ? base : (base + chunk).slice(0, 32_000) } : {}),
          };
        });
      });
    };
    const clearReadProblem = () => setUi(prev => ({
      ...prev, refreshingConflict: false, invalidated: false,
      problem: prev.problem?.source === 'write' ? prev.problem : undefined,
    }));
    const invalidate = (status: number) => {
      const partialPatch = settlePartial(false);
      cancelFrame();
      if ([401, 403, 404].includes(status)) {
        if (remembered(sessionKey) === sessionId) remember(sessionKey, null);
        setSessionId(null);
        setSession(undefined);
      }
      const stale = status === 409;
      if (stale) setSession(undefined);
      patchLive({ ...CLEAR_STREAM, ...partialPatch, reconnecting: false });
      patchUi({ invalidated: stale, problem: { source: 'read', message: stale ? '这次对话的依据已更新，请开始新对话。' : '暂时无法读取这次对话。' },
      });
    };
    const hydrateOnce = () => {
      if (!didHydrate) {
        didHydrate = true;
        void hydrate('stream');
      }
    };
    const isPendingTurn = (turnId: string) => {
      const prev = sessionRef.current;
      return Boolean(!retiredTurns.has(turnId) && prev?.id === sessionId && prev.status === 'pending' &&
        prev.currentTurnId === turnId && !prev.turns.some(t => t.turnId === turnId),
      );
    };

    async function hydrate(mode: 'stream' | 'complete' | 'assessment', completed?: SessionEvent['session']) {
      if (mode === 'assessment' && reading) return;
      reading = true;
      const number = ++readNumber;
      const atRequest = sessionRef.current;
      const requestedBatch = batch;
      try {
        const hints = mountBatches(knownIds(sessionId!))[0] ?? [];
        const current = await api<Session>(mountQuery(sessionPath(sessionId!), hints), { signal: controller.signal });
        if (controller.signal.aborted || number !== readNumber || (mode === 'stream' && terminal)) return;
        const latest = sessionRef.current;
        if (completed && (completed.currentTurnId !== current.currentTurnId || completed.status !== current.status)) {
          invalidate(0);
          return;
        }
        if (
          current.id !== sessionId || current.caseId !== caseId || !Array.isArray(current.turns) ||
          (latest?.currentTurnId !== current.currentTurnId && latest?.turns.some(t => t.turnId === current.currentTurnId)) ||
          (latest !== atRequest && latest?.currentTurnId !== current.currentTurnId) ||
          (latest?.currentTurnId === current.currentTurnId && latest?.status === 'ready' && current.status === 'pending')
        ) return;
        if (batch?.order && requestedBatch !== batch && current.status === 'pending' && current.currentTurnId === batch.turn) delete current.artifacts;
        setSession(readSession(current, latest, atRequest, new Set(hints)));
        clearReadProblem();
        if (current.status !== 'pending') {
          const partialPatch = settlePartial(current.status === 'ready');
          deltaState = undefined;
          batch = undefined;
          patchLive({ ...CLEAR_STREAM, ...partialPatch });
          if (current.currentTurnId) retiredTurns.add(current.currentTurnId);
        } else if (mode === 'complete') {
          patchLive(CLEAR_STREAM);
        }
      } catch (error) {
        if (controller.signal.aborted || number !== readNumber || (mode === 'stream' && terminal)) return;
        const status = error instanceof ApiError ? error.status : 0;
        if (mode === 'complete' || TERMINAL_READ.has(status)) {
          if (TERMINAL_READ.has(status)) {
            terminal = true;
            disconnect();
          }
          invalidate(status);
        }
      } finally {
        if (number === readNumber) reading = false;
      }
    }
    readAssessment.current = () => hydrate('assessment');

    function receive(event: MessageEvent<string>): SessionEvent | undefined {
      if (pausedRef.current) return;
      const update = parseJson<SessionEvent>(event.data);
      if (
        !update || terminal || controller.signal.aborted || update.session?.id !== sessionId ||
        update.session.caseId !== caseId || typeof update.session.currentTurnId !== 'string' ||
        (update.message !== undefined && typeof update.message !== 'string')
      ) return;
      clearReadProblem();
      setLive(prev => (prev.reconnecting ? { ...prev, reconnecting: false } : prev));
      return update;
    }

    function connect() {
      disconnect();
      if (controller.signal.aborted || terminal || (typeof document !== 'undefined' && document.visibilityState !== 'visible')) return;
      const { knownIds: seedKnown, hints, covered } = seedHints(sessionId!);
      const stream = sessionEvents(sessionId!, hints, { includeMounts: true });
      source = stream;
      unbindMounts = bindMounts(stream, sessionId!, covered, seedKnown);
      const on = (type: string, fn: (e: MessageEvent<string>) => void, liveOnly = true) =>
        stream.addEventListener(type, (e: MessageEvent<string>) => {
          if (source !== stream || controller.signal.aborted || terminal || (liveOnly && pausedRef.current)) return;
          fn(e);
        });

      on('delta', e => {
        const chunk = parseDeltaEvent(e.data);
        if (!chunk || !isPendingTurn(chunk.turnId)) return;
        const next = applyDeltaChunk(deltaState, chunk, sessionRef.current!.currentTurnId!);
        if (next === deltaState) return;
        deltaState = next;
        hasQueuedReply = true;
        queuedReply = next?.text;
        scheduleFlush();
        hydrateOnce();
      });

      on('activity', e => {
        const item = parseActivityEvent(e.data);
        if (!item || !isPendingTurn(item.turnId)) return;
        if (item.kind === 'thinking') {
          queuedThinking += item.delta;
          scheduleFlush();
        } else if (item.kind === 'tool') {
          setLive(prev => ({ ...prev, liveToolSteps: upsertToolStep(prev.liveToolSteps, item.step) }));
        } else if (item.kind === 'artifact_preview') {
          setLive(prev => ({
            ...prev,
            liveArtifactPreviews: upsertArtifactPreview(prev.liveArtifactPreviews, {
              id: item.id,
              view: item.view,
            }),
          }));
        }
        hydrateOnce();
      });

      on('progress', e => {
        const update = receive(e);
        if (!update || update.session.status !== 'pending') return;
        const previous = sessionRef.current;
        const turn = update.session.currentTurnId!;
        if (retiredTurns.has(turn) || (previous?.currentTurnId === turn && previous?.status !== 'pending') || previous?.turns.some(t => t.turnId === turn)) return;
        if (previous?.currentTurnId && previous.currentTurnId !== turn) {
          cancelFrame();
          retiredTurns.add(previous.currentTurnId);
          patchLive({ thinkingText: undefined, liveToolSteps: [], liveArtifactPreviews: [] });
        }
        const ids = update.authorizedMountIds;
        batch = { id: e.lastEventId, turn, frame: update };
        if (ids !== undefined) {
          batch.order = new Map(Array.isArray(ids) && ids.every(id => typeof id === 'string') ? ids.map((id, i) => [id, i]) : []);
          for (const id of batch.order.keys()) covered.add(id);
        }
        const next = { ...previous, ...update.session };
        if (previous?.currentTurnId !== next.currentTurnId) delete next.currentObject;
        const mounted: MountedSession = {
          ...next,
          turns: previous?.turns ?? [],
          uncertain: previous?.uncertain ?? new Set<string>(),
          withdrawn: previous?.withdrawn ?? new Set(),
          mounts: previous?.mounts.filter(m => m.turnId === turn || previous.turns.some(t => t.turnId === m.turnId)) ?? [],
        };
        setSession(batch.order ? authorizeMounts(mounted, turn, batch.order, update, covered) : mounted);
        deltaState = nextProgressDelta(deltaState, turn, update);
        patchLive({ progressLabel: update.phase ? PROGRESS_LABELS[update.phase] : undefined, streamingReply: deltaState?.text || undefined,
          });
        hydrateOnce();
      }, false,
      );

      on('artifact-snapshot', e => {
        const input = parseJson<unknown>(e.data);
        if (input === undefined || !batch || e.lastEventId !== batch.id || batch.turn !== sessionRef.current?.currentTurnId) return;
        const latest = sessionRef.current;
        const next = streamSnapshot(latest, input, batch.order);
        if (next && next !== latest) setSession(batch.order ? authorizeMounts(next, batch.turn, batch.order, batch.frame, covered) : next);
      });

      on('complete', e => {
        const update = receive(e);
        if (!update || retiredTurns.has(update.session.currentTurnId!)) return;
        retiredTurns.add(update.session.currentTurnId!);
        batch = undefined;
        const partialPatch = settlePartial(update.session.status === 'ready', update.message);
        cancelFrame();
        deltaState = undefined;
        if (!refresh && !sessionRef.current?.mounts.length && baseline?.currentTurnId === update.session.currentTurnId && baseline?.status === update.session.status) {
          patchLive({ ...CLEAR_STREAM, ...partialPatch });
          return;
        }
        patchLive({ ...CLEAR_STREAM, ...partialPatch, streamingReply: update.message });
        void hydrate('complete', update.session);
      }, false,
      );

      on('session-error', e => {
        const parsed = parseJson<{ status: number }>(e.data);
        if (!parsed) return;
        terminal = true;
        ++readNumber;
        disconnect();
        invalidate(parsed.status);
      }, false,
      );

      stream.onerror = () => {
        if (source !== stream || controller.signal.aborted || terminal) return;
        batch = undefined;
        patchLive({ reconnecting: true, ...(queuedReply ? { streamingReply: queuedReply } : {}) });
        const closed = stream.readyState === EventSource.CLOSED;
        disconnect();
        if (closed && sessionRef.current?.status === 'pending') void hydrate('complete');
        reconnectTimer = setTimeout(connect, 1000);
      };
    }

    const onVisibility = () => (document.visibilityState === 'visible' ? connect() : disconnect());
    connect();
    if (refresh) void hydrate('stream');
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', disconnect);
    window.addEventListener('pageshow', connect);
    const poll = setInterval(() => {
      if (!terminal && !controller.signal.aborted && !reading && !pausedRef.current &&
          sessionRef.current?.id === sessionId && sessionRef.current.status === 'pending') void hydrate('stream');
    }, 12_000);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', disconnect);
      window.removeEventListener('pageshow', connect);
      disconnect();
      controller.abort();
      clearInterval(poll);
      readAssessment.current = undefined;
    };
  }, [active, bindMounts, caseId, refresh, seedHints, sessionId, sessionKey]);

  useEffect(() => setLive(EMPTY_LIVE), [sessionId]);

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

  const draftStorageKey = sessionId ? `draft:session:${sessionId}` : null;
  useEffect(() => {
    if (!draftStorageKey || !session?.currentTurnId) return;
    const saved = remembered(draftStorageKey);
    if (saved) setDraft(prev => (prev?.text ? prev : { text: saved, parentId: session.currentTurnId! }));
  }, [draftStorageKey, session?.currentTurnId]);

  async function perform(op: Operation): Promise<boolean> {
    if (inFlight.current) return false;
    inFlight.current = true;
    setLive(EMPTY_LIVE);
    patchUi({ busy: true, conflict: false, problem: undefined, sendingAnswer: op.kind === 'answer' ? op.answer : op.question });
    try {
      const common = { allowBackgroundUnderstanding: op.allowBackgroundUnderstanding, currentObject: op.currentObject, route: op.route, mcpGrants: op.mcpGrants, requestId: op.requestId,
      };
      const result = op.kind === 'create'
        ? await api<Session>('/sessions', { method: 'POST', body: { ...common, caseId, question: op.question, attachment: op.attachment },
            })
        : await api<Session>(`${sessionPath(op.sessionId)}/answers`, { method: 'POST', body: { ...common, answer: op.answer, parentId: op.parentId },
            });
      if (result.caseId !== caseId || (op.kind === 'answer' && result.id !== op.sessionId)) throw new Error('Session identity mismatch');
      remember(sessionKey, result.id);
      if (op.kind === 'create') remember(createKey, null);
      remember(`draft:session:${result.id}`, null);
      setSessionId(result.id);
      setSession(readSession(result, sessionRef.current));
      patchUi({ refreshingConflict: false, invalidated: false });
      setDraft(undefined);
      setRetryOperation(undefined);
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.code === 'provider_account_confirmation_required') {
        patchUi({ accountConflict: true });
        setRetryOperation(undefined);
        return false;
      }
      if (op.kind === 'answer' && error instanceof ApiError && error.status === 409) {
        setRetryOperation(undefined);
        patchUi({ conflict: true, refreshingConflict: true });
        setRefresh(n => n + 1);
        return false;
      }
      const rejected = error instanceof ApiError && REJECTED_WRITE.has(error.status);
      if (rejected && op.kind === 'create') remember(createKey, null);
      setRetryOperation(rejected ? undefined : op);
      patchUi({ problem: { source: 'write', message: writeErrorMessage(error, op) } });
      return false;
    } finally {
      inFlight.current = false;
      patchUi({ busy: false, sendingAnswer: undefined });
    }
  }

  function start(question?: string, attachment?: StudyAttachment, mcpGrants?: McpGrant[], route?: Route, currentObject?: CurrentObject, allowBackgroundUnderstanding?: boolean,
  ): Promise<boolean> {
    if (inFlight.current || retryOperation) return Promise.resolve(false);
    patchUi({ accountConflict: false });
    const text = question?.trim();
    const id = text ? requestId() : (remembered(createKey) ?? requestId());
    if (!text) remember(createKey, id);
    return perform({ kind: 'create', allowBackgroundUnderstanding, currentObject, route, mcpGrants, requestId: id, ...(text ? { question: text } : {}), ...(attachment ? { attachment } : {}),
    });
  }

  function send(mcpGrants?: McpGrant[], route?: Route, currentObject?: CurrentObject, allowBackgroundUnderstanding?: boolean, overrideAnswer?: string,
  ): Promise<boolean> {
    const hasOverride = typeof overrideAnswer === 'string';
    const answer = (hasOverride ? overrideAnswer : draft?.text)?.trim();
    const parentId = session?.currentTurnId;
    if (!session || session.status !== 'ready' || !answer || !parentId || (!hasOverride && draft?.parentId !== parentId) || retryOperation || ui.accountConflict) {
      return Promise.resolve(false);
    }
    return perform({ kind: 'answer', allowBackgroundUnderstanding, currentObject, route, mcpGrants, requestId: requestId(), sessionId: session.id, parentId, answer,
    });
  }

  async function cancel(): Promise<boolean> {
    const activeId = sessionRef.current?.id ?? sessionId;
    if (!activeId || ui.cancelling) return false;
    patchUi({ cancelling: true });
    try {
      const res = await api<{ cancelled: boolean; session: Session }>(`${sessionPath(activeId)}/cancel`, { method: 'POST' });
      if (res.session) setSession(readSession(res.session, sessionRef.current));
      const partial = replyRef.current?.trim();
      patchLive({ streamingReply: undefined, progressLabel: undefined, liveToolSteps: [],
        liveArtifactPreviews: [],
        ...(partial && res.session?.status !== 'ready' ? { interruptedReply: partial } : {}),
      });
      return res.cancelled;
    } catch (error) {
      patchUi({ problem: { source: 'write', message: formatLearnerError(error, '暂时无法停止生成，请稍后再试。') } });
      return false;
    } finally {
      patchUi({ cancelling: false });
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
    ...ui, ...live, sessionId, session: visibleSession, mountsConfirmed: Boolean(permissions),
    applySnapshot, draft: draft?.text ?? '',
    outdatedDraft: Boolean(draft?.text.trim() && draft.parentId !== session?.currentTurnId),
    editDraft, clearInterruptedReply: () => patchLive({ interruptedReply: undefined }),
    retryOperation, reload: () => setRefresh(n => n + 1), start, send, cancel, retry,
  };
}

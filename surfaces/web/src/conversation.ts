import { useEffect, useEffectEvent, useRef, useState } from "react";
import { api, ApiError, formatLearnerError, remember, remembered, requestId, sessionEvents, sessionPath, type Session, type SessionEvent, type StudyAttachment } from "./api";

import type { CurrentObject } from "./current-record";
import type { Route, McpGrant } from './model-route';
import { mountBatches, mountQuery } from "./presentation/mount-coverage.ts";
import { editorDrafts } from "./presentation/editor-draft";
import { useMountPermissionsTracker } from "./presentation/mount-permissions";
import { authorizeMounts, refreshDraftBases, readSession, receiptSnapshot, streamSnapshot, type MountedSession, type ArtifactSnapshotV1 } from "./presentation/session-artifacts";
import { applyDeltaChunk, parseActivityEvent, parseDeltaEvent, progressDeltaState, reconcileProgressText, upsertToolStep, type DeltaState, type LiveToolStep } from "./stream-delta";
export type { LiveToolStep } from "./stream-delta";

type Operation = {allowBackgroundUnderstanding?: boolean | undefined; currentObject?: CurrentObject | undefined} & (
  | { kind: "create"; route?: Route | undefined; mcpGrants?: McpGrant[] | undefined; requestId: string; question?: string; attachment?: StudyAttachment }
  | { kind: "answer"; route?: Route | undefined; mcpGrants?: McpGrant[] | undefined; requestId: string; sessionId: string; parentId: string; answer: string });

export const teachCompanionMarker = '[活动：我来教同伴]\n';

const progressLabels: Record<NonNullable<SessionEvent["phase"]>, string> = {
  queued: "正在等待同伴…",
  thinking: "同伴正在处理你的问题…",
  reading: "同伴正在查看学习记录…",
  checking: "同伴正在核对这轮教学任务…",
  replying: "同伴正在回复…",
};

export function useConversation(caseId: string, active: boolean, initialSession?: Session, restore = true) {
  const sessionKey = `session:${caseId}`;
  const createKey = `create:${caseId}`;
  const [sessionId, setSessionId] = useState(() => initialSession?.id ?? (restore ? remembered(sessionKey) : null));
  const [session, renderSession] = useState(() => initialSession && readSession(initialSession));
  const sessionRef = useRef(session);
  function setSession(value: MountedSession | undefined) {
    const prior = sessionRef.current?.mounts;
    if (prior && prior !== value?.mounts) {
      const retained = new Set(value?.mounts);
      for (const mount of prior) if (!retained.has(mount)) editorDrafts.delete(mount);
    }
    sessionRef.current = value;
    renderSession(value);
  }
  const lastGrants = useRef<{ session: string; ids: ReadonlySet<string> }>(undefined);
  function knownIds(id: string) {
    const latest = sessionRef.current;
    return [...new Set([...(latest?.id === id ? latest.mounts.map(m => m.mountId) : []),
      ...(lastGrants.current?.session === id ? lastGrants.current.ids : [])])];
  }
  const { permissions, seedHints, bind: bindMounts } = useMountPermissionsTracker(sessionId, active, knownIds, (watchedSession, removed, unknown, ids) => {
    lastGrants.current = { session: watchedSession, ids };
    const latest = sessionRef.current;
    if (!latest || latest.id !== watchedSession || (!removed.length && !unknown.length)) return;
    const withdrawn = new Set([...latest.withdrawn, ...removed]);
    const uncertain = new Set([...latest.uncertain, ...unknown].filter(id => !withdrawn.has(id)));
    setSession({ ...latest, withdrawn, uncertain, mounts: latest.mounts.filter(m => !withdrawn.has(m.mountId)) });
  });
  // Reads, receipts and turn events supply content. Only the current session
  // permission stream can make that content visible, including after completion.
  const connection = permissions?.connection;
  const [checkedConnection, setCheckedConnection] = useState<symbol>();
  const visibleSession = session && {
    ...session,
    mounts: session.mounts.filter(m => session.id === sessionId && permissions?.ids.has(m.mountId) && !session.uncertain.has(m.mountId) &&
      (!editorDrafts.has(m) || checkedConnection === connection)),
  };
  function applySnapshot(sent: ArtifactSnapshotV1, input: unknown) {
    const latest = sessionRef.current;
    if (!latest?.mounts.some(m => m.sessionId === sent.sessionId && m.turnId === sent.turnId && m.mountId === sent.mountId)) return;
    if (input === null) {
      if (latest.mounts.includes(sent))
        setSession({ ...latest, uncertain: new Set([...latest.uncertain, sent.mountId]) });
    } else if (input === undefined) setRefresh(n => n + 1);
    else setSession(receiptSnapshot(latest, sent, input));
  }
  const [draft, setDraft] = useState<{ text: string; parentId: string }>();
  const [cancelling, setCancelling] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [refreshingConflict, setRefreshingConflict] = useState(false);
  const [invalidated, setInvalidated] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [retryOperation, setRetryOperation] = useState<Operation>();
  const [accountConflict, setAccountConflict] = useState(false);
  const [sendingAnswer, setSendingAnswer] = useState<string>();
  const [problem, setProblem] = useState<{ source: "read" | "write"; message: string }>();
  const [refresh, setRefresh] = useState(0);

  const uncertainKey = JSON.stringify([...(session?.uncertain ?? [])].sort());
  const checkDraftBases = useEffectEvent(async (signal: AbortSignal) => {
    const prior = sessionRef.current;
    if (!prior || prior.id !== sessionId || !permissions) return;
    const ids = new Set(prior.uncertain);
    for (const m of prior.mounts) if (editorDrafts.has(m) && checkedConnection !== connection) ids.add(m.mountId);
    if (prior.status !== "pending") for (const id of permissions.ids) {
      if (!prior.withdrawn.has(id) && !prior.mounts.some(m => m.mountId === id)) ids.add(id);
    }
    for (const batch of mountBatches(ids)) {
      const read = await api<Session>(mountQuery(sessionPath(prior.id), batch), { signal });
      if (signal.aborted) return;
      if (read.id !== prior.id || read.caseId !== caseId || !Array.isArray(read.turns))
        throw new Error("Session identity mismatch");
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
        if (!controller.signal.aborted)
          setProblem({ source: "read", message: "暂时无法核对作品版本，草稿保留在当前页面。请重试。" });
      }
      if (!controller.signal.aborted && sessionRef.current?.uncertain.size)
        timer = setTimeout(check, 15000);
    }
    void check();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [permissions, connection, uncertainKey, session?.id, refresh]);

  const [streamingReply, setStreamingReply] = useState<string>();
  const [interruptedReply, setInterruptedReply] = useState<string>();
  const streamingReplyRef = useRef<string | undefined>(undefined);
  streamingReplyRef.current = streamingReply;
  const [thinkingText, setThinkingText] = useState<string>();
  const [liveToolSteps, setLiveToolSteps] = useState<readonly LiveToolStep[]>([]);
  const [progressLabel, setProgressLabel] = useState<string>();
  const [reconnecting, setReconnecting] = useState(false);

  const readAssessment = useRef<(() => Promise<void>) | undefined>(undefined);
  const queuedSubmissions = JSON.stringify(visibleSession?.mounts.flatMap(m => m.assessment?.state === 'queued'
    ? [[m.turnId, m.mountId, m.assessment.submissionRef.id, m.assessment.submissionRef.rev]] : []) ?? []);

  const pauseTurnEventsRef = useRef(false);
  pauseTurnEventsRef.current = Boolean(retryOperation);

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
    let deltaFrame: number | null = null;
    let queuedReply: string | undefined;
    let thinkingFrame: number | null = null;
    let queuedThinking = "";
    const settlePartial = (ready: boolean, fallback?: string) => {
      const partial = ready ? undefined : (fallback?.trim() || (deltaState?.text || queuedReply || streamingReplyRef.current || "").trim() || undefined);
      if (partial) setInterruptedReply(partial);
      else if (ready) setInterruptedReply(undefined);
      queuedReply = undefined;
    };

    function cancelStreamFrames() {
      if (deltaFrame !== null) { cancelAnimationFrame(deltaFrame); deltaFrame = null; }
      if (thinkingFrame !== null) { cancelAnimationFrame(thinkingFrame); thinkingFrame = null; }
      queuedThinking = "";
    }

    function disconnect() {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      cancelStreamFrames();
      unbindMounts?.();
      unbindMounts = undefined;
      source?.close();
      source = undefined;
    }

    function scheduleDeltaFlush(text: string | undefined) {
      queuedReply = text;
      if (deltaFrame !== null) return;
      deltaFrame = requestAnimationFrame(() => {
        deltaFrame = null;
        if (terminal || controller.signal.aborted) return;
        setProgressLabel(prev => (prev === progressLabels.replying ? prev : progressLabels.replying));
        setStreamingReply(queuedReply);
      });
    }

    function scheduleThinkingFlush(delta: string) {
      queuedThinking += delta;
      if (thinkingFrame !== null) return;
      thinkingFrame = requestAnimationFrame(() => {
        thinkingFrame = null;
        const buffered = queuedThinking;
        queuedThinking = "";
        if (!buffered || terminal || controller.signal.aborted) return;
        setThinkingText(current => {
          const base = current ?? "";
          return base.length >= 32_000 ? base : (base + buffered).slice(0, 32_000);
        });
      });
    }

    function clearReadProblem() {
      setRefreshingConflict(false);
      setInvalidated(false);
      setProblem(previous => previous?.source === "write" ? previous : undefined);
    }

    function invalidate(status: number) {
      settlePartial(false);
      cancelStreamFrames();
      if ([401, 403, 404].includes(status)) {
        if (remembered(sessionKey) === sessionId) remember(sessionKey, null);
        setSessionId(null);
        setSession(undefined);
      }
      const staleEvidence = status === 409;
      setInvalidated(staleEvidence);
      if (staleEvidence) setSession(undefined);
      setStreamingReply(undefined);
      setThinkingText(undefined);
      setLiveToolSteps([]);
      setProgressLabel(undefined);
      setProblem({
        source: "read",
        message: staleEvidence ? "这次对话的依据已更新，请开始新对话。" : "暂时无法读取这次对话。",
      });
    }

    async function hydrate(mode: 'stream' | 'complete' | 'assessment', completed?: SessionEvent["session"]) {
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
        if (current.id !== sessionId || current.caseId !== caseId || !Array.isArray(current.turns) ||
            (latest?.currentTurnId !== current.currentTurnId && latest?.turns.some(t => t.turnId && t.turnId === current.currentTurnId)) ||
            (latest !== atRequest && latest?.currentTurnId !== current.currentTurnId) ||
            (latest?.currentTurnId === current.currentTurnId && latest?.status === "ready" && current.status === "pending")) return;
        // A later stream header owns this turn's complete mount set. Its
        // snapshots follow on the same connection, including after reconnect.
        if (batch?.order && requestedBatch !== batch && current.status === 'pending' && current.currentTurnId === batch.turn)
          delete current.artifacts;
        setSession(readSession(current, latest, atRequest, new Set(hints)));
        clearReadProblem();
        if (current.status !== "pending") {
          settlePartial(current.status === "ready");
          deltaState = undefined;
          batch = undefined;
          setStreamingReply(undefined);
          setThinkingText(undefined);
          setLiveToolSteps([]);
          setProgressLabel(undefined);
          if (current.currentTurnId) retiredTurns.add(current.currentTurnId);
        }
        if (mode === 'complete') {
          setStreamingReply(undefined);
          setThinkingText(undefined);
          setLiveToolSteps([]);
          setProgressLabel(undefined);
        }
      } catch (error) {
        if (controller.signal.aborted || number !== readNumber || (mode === 'stream' && terminal)) return;
        const status = error instanceof ApiError ? error.status : 0;
        if (mode === 'complete' || [401, 403, 404, 409].includes(status)) {
          if ([401, 403, 404, 409].includes(status)) {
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
      if (pauseTurnEventsRef.current) return;
      let update: SessionEvent;
      try { update = JSON.parse(event.data); } catch { return; }
      if (terminal || controller.signal.aborted || update?.session?.id !== sessionId ||
          update.session.caseId !== caseId || typeof update.session.currentTurnId !== "string" ||
          (update.message !== undefined && typeof update.message !== "string")) return;
      clearReadProblem();
      setReconnecting(false);
      return update;
    }

    function connect() {
      disconnect();
      if (controller.signal.aborted || terminal) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      const { knownIds: seedKnown, hints, covered } = seedHints(sessionId!);
      const stream = sessionEvents(sessionId!, hints, { includeMounts: true });
      source = stream;
      unbindMounts = bindMounts(stream, sessionId!, covered, seedKnown);

      stream.addEventListener("delta", (event: MessageEvent<string>) => {
        if (source !== stream || terminal || controller.signal.aborted || pauseTurnEventsRef.current) return;
        const chunk = parseDeltaEvent(event.data);
        if (!chunk) return;
        const previous = sessionRef.current;
        if (retiredTurns.has(chunk.turnId) || !previous || previous.id !== sessionId ||
            previous.status !== "pending" || previous.currentTurnId !== chunk.turnId ||
            previous.turns.some(turn => turn.turnId === chunk.turnId)) return;
        const next = applyDeltaChunk(deltaState, chunk, previous.currentTurnId);
        if (next === deltaState) return;
        deltaState = next;
        scheduleDeltaFlush(next?.text);
        if (!didHydrate) {
          didHydrate = true;
          void hydrate('stream');
        }
      });

      stream.addEventListener("activity", (event: MessageEvent<string>) => {
        if (source !== stream || terminal || controller.signal.aborted || pauseTurnEventsRef.current) return;
        const item = parseActivityEvent(event.data);
        if (!item) return;
        const previous = sessionRef.current;
        if (retiredTurns.has(item.turnId) || !previous || previous.id !== sessionId ||
            previous.status !== "pending" || previous.currentTurnId !== item.turnId ||
            previous.turns.some(turn => turn.turnId === item.turnId)) return;
        if (item.kind === "thinking") {
          scheduleThinkingFlush(item.delta);
        } else {
          setLiveToolSteps(current => upsertToolStep(current, item.step));
        }
        if (!didHydrate) {
          didHydrate = true;
          void hydrate('stream');
        }
      });

      stream.addEventListener("progress", (event: MessageEvent<string>) => {
        if (source !== stream) return;
        const update = receive(event);
        if (!update || update.session.status !== "pending") return;
        const previous = sessionRef.current;
        const turn = update.session.currentTurnId!;
        if (retiredTurns.has(turn)) return;
        if ((previous?.currentTurnId === update.session.currentTurnId && previous?.status !== "pending") ||
            previous?.turns.some(t => t.turnId === update.session.currentTurnId)) return;
        if (previous?.currentTurnId && previous.currentTurnId !== turn) {
          cancelStreamFrames();
          retiredTurns.add(previous.currentTurnId);
          setThinkingText(undefined);
          setLiveToolSteps([]);
        }
        const ids = update.authorizedMountIds;
        batch = { id: event.lastEventId, turn, frame: update };
        if (ids !== undefined) {
          batch.order = new Map(Array.isArray(ids) && ids.every(id => typeof id === 'string')
            ? ids.map((id, i) => [id, i]) : []);
        }
        for (const id of batch.order?.keys() ?? []) covered.add(id);
        const next = { ...previous, ...update.session };
        if (previous?.currentTurnId !== next.currentTurnId) delete next.currentObject;
        const mounted = { ...next, turns: previous?.turns ?? [], uncertain: previous?.uncertain ?? new Set<string>(), withdrawn: previous?.withdrawn ?? new Set(),
          mounts: previous?.mounts.filter(m => m.turnId === update.session.currentTurnId || previous.turns.some(t => t.turnId === m.turnId)) ?? [] };
        setSession(batch.order ? authorizeMounts(mounted, turn, batch.order, update, covered) : mounted);
        setProgressLabel(update.phase ? progressLabels[update.phase] : undefined);
        const nonReplyingReset = update.message === undefined && update.phase !== undefined && update.phase !== "replying";
        deltaState = nonReplyingReset
          ? (deltaState?.turnId === turn ? { ...deltaState, text: "" } : undefined)
          : deltaState?.turnId === turn && update.message === undefined
            ? deltaState
            : deltaState?.turnId === turn
              ? { ...deltaState, text: reconcileProgressText(deltaState, update.message) ?? deltaState.text }
              : progressDeltaState(turn, update.message);
        setStreamingReply(deltaState?.text || undefined);
        // Restore prior turns for a remembered session while the current one streams.
        if (!didHydrate) {
          didHydrate = true;
          void hydrate('stream');
        }
      });

      stream.addEventListener("artifact-snapshot", (event: MessageEvent<string>) => {
        if (source !== stream || controller.signal.aborted || terminal || pauseTurnEventsRef.current) return;
        let input: unknown;
        try { input = JSON.parse(event.data); } catch { return; }
        if (!batch || event.lastEventId !== batch.id || batch.turn !== sessionRef.current?.currentTurnId) return;
        const latest = sessionRef.current;
        const next = streamSnapshot(latest, input, batch.order);
        if (!next || next === latest) return;
        setSession(batch.order ? authorizeMounts(next, batch.turn, batch.order, batch.frame, covered) : next);
      });

      // Persistent ?includeMounts=1 stream stays open across turns to deliver mount revocations and future turns.
      stream.addEventListener("complete", (event: MessageEvent<string>) => {
        if (source !== stream) return;
        const update = receive(event);
        if (!update || retiredTurns.has(update.session.currentTurnId!)) return;
        retiredTurns.add(update.session.currentTurnId!);
        batch = undefined;
        settlePartial(update.session.status === "ready", update.message);
        cancelStreamFrames();
        if (!refresh && !sessionRef.current?.mounts.length && baseline?.currentTurnId === update.session.currentTurnId && baseline?.status === update.session.status) {
          deltaState = undefined;
          setStreamingReply(undefined);
          setThinkingText(undefined);
          setLiveToolSteps([]);
          setProgressLabel(undefined);
          return;
        }
        // Render the accepted public reply immediately, then hydrate the
        // learner's authorized session view once. The stream never carries audit fields.
        deltaState = undefined;
        setStreamingReply(update.message);
        setThinkingText(undefined);
        setLiveToolSteps([]);
        setProgressLabel(undefined);
        void hydrate('complete', update.session);
      });

      stream.addEventListener("session-error", (event: MessageEvent<string>) => {
        if (source !== stream || controller.signal.aborted || terminal) return;
        let status: number;
        try { status = JSON.parse(event.data).status; } catch { return; }
        terminal = true;
        ++readNumber;
        disconnect();
        setReconnecting(false);
        invalidate(status);
      });

      stream.onerror = () => {
        if (source !== stream || controller.signal.aborted || terminal) return;
        batch = undefined;
        setReconnecting(true);
        if (queuedReply) setStreamingReply(queuedReply);
        const closed = stream.readyState === EventSource.CLOSED;
        disconnect();
        if (closed && sessionRef.current?.status === "pending") void hydrate('complete');
        reconnectTimer = setTimeout(connect, 1000);
      };
    }

    const onVisibility = () => {
      if (document.visibilityState === 'visible') connect();
      else disconnect();
    };

    connect();
    if (refresh) void hydrate('stream');
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', disconnect);
    window.addEventListener('pageshow', connect);

    const pendingPollTimer = setInterval(() => {
      if (terminal || controller.signal.aborted || reading || pauseTurnEventsRef.current) return;
      if (sessionRef.current?.id === sessionId && sessionRef.current.status === "pending") {
        void hydrate('stream');
      }
    }, 12_000);

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', disconnect);
      window.removeEventListener('pageshow', connect);
      disconnect();
      controller.abort();
      clearInterval(pendingPollTimer);
      readAssessment.current = undefined;
    };
  }, [active, bindMounts, caseId, refresh, seedHints, sessionId, sessionKey]);

  useEffect(() => {
    setStreamingReply(undefined);
    setInterruptedReply(undefined);
    setThinkingText(undefined);
    setLiveToolSteps([]);
    setProgressLabel(undefined);
  }, [sessionId]);

  // All queued works in this session share one bounded sequence of authorized reads.
  useEffect(() => {
    if (!active || busy || retryOperation || queuedSubmissions === '[]') return;
    const delays = [1000, 2000, 4000, 8000, 15000, 30000];
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    function schedule(index: number) {
      if (cancelled || index >= delays.length) return;
      timer = setTimeout(async () => {
        await readAssessment.current?.();
        schedule(index + 1);
      }, delays[index]);
    }
    schedule(0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [active, busy, retryOperation, sessionId, queuedSubmissions]);

  const draftStorageKey = sessionId ? `draft:session:${sessionId}` : null;
  useEffect(() => {
    if (!draftStorageKey || !session?.currentTurnId) return;
    const saved = remembered(draftStorageKey);
    if (saved) {
      setDraft(prev => (prev?.text ? prev : { text: saved, parentId: session.currentTurnId! }));
    }
  }, [draftStorageKey, session?.currentTurnId]);

  async function perform(operation: Operation): Promise<boolean> {
    if (inFlight.current) return false;
    inFlight.current = true;
    setBusy(true);
    setSendingAnswer(operation.kind === "answer" ? operation.answer : operation.question);
    setStreamingReply(undefined);
    setInterruptedReply(undefined);
    setThinkingText(undefined);
    setLiveToolSteps([]);
    setProgressLabel(undefined);
    setReconnecting(false);
    setProblem(undefined);
    setConflict(false);
    try {
      const result = operation.kind === "create"
        ? await api<Session>("/sessions", {
          method: "POST",
          body: { allowBackgroundUnderstanding: operation.allowBackgroundUnderstanding, currentObject: operation.currentObject, route: operation.route, mcpGrants: operation.mcpGrants, caseId, requestId: operation.requestId, question: operation.question, attachment: operation.attachment },
        })
        : await api<Session>(`${sessionPath(operation.sessionId)}/answers`, {
          method: "POST",
          body: { allowBackgroundUnderstanding: operation.allowBackgroundUnderstanding, currentObject: operation.currentObject, route: operation.route, mcpGrants: operation.mcpGrants, answer: operation.answer, parentId: operation.parentId, requestId: operation.requestId },
        });
      if (result.caseId !== caseId || (operation.kind === "answer" && result.id !== operation.sessionId)) {
        throw new Error("Session identity mismatch");
      }
      remember(sessionKey, result.id);
      if (operation.kind === "create") remember(createKey, null);
      remember(`draft:session:${result.id}`, null);
      setSessionId(result.id);
      setSession(readSession(result, sessionRef.current));
      setRefreshingConflict(false);
      setInvalidated(false);
      setDraft(undefined);
      setRetryOperation(undefined);
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.code === 'provider_account_confirmation_required') {
        setAccountConflict(true);
        setRetryOperation(undefined);
        return false;
      }
      if (operation.kind === "answer" && error instanceof ApiError && error.status === 409) {
        setRetryOperation(undefined);
        setConflict(true);
        setRefresh(n => n + 1);
        setRefreshingConflict(true);
        return false;
      }
      const rejected = error instanceof ApiError && [400, 401, 403, 404, 409, 413, 415, 422].includes(error.status);
      if (rejected && operation.kind === "create") remember(createKey, null);
      setRetryOperation(rejected ? undefined : operation);
      setProblem({
        source: "write",
        message: operation.currentObject && error instanceof ApiError && error.status === 403 ? "这条记录当前无法用于教学。可解除关联后继续。要使用这条记录，请在「学习设置 → 学习记录访问」检查记录和模型授权，再从记录重新提问。" :
          error instanceof ApiError && error.status === 409 ? "请求与已有记录冲突，请核对后重新发送。" :
          error instanceof ApiError && error.status === 422 ? "这次对话使用原模型端点，请新建对话以使用当前端点。" :
          formatLearnerError(error, operation.kind === "create" ? "暂时无法开始对话，草稿已保留。" : "暂时无法发送这条作答，草稿已保留。"),
      });
      return false;
    } finally {
      inFlight.current = false;
      setBusy(false);
      setSendingAnswer(undefined);
    }
  }

  function start(question?: string, attachment?: StudyAttachment, mcpGrants?: McpGrant[], route?: Route, currentObject?: CurrentObject, allowBackgroundUnderstanding?: boolean): Promise<boolean> {
    if (inFlight.current || retryOperation) return Promise.resolve(false);
    setAccountConflict(false);
    const text = question?.trim();
    const id = text ? requestId() : remembered(createKey) ?? requestId();
    if (!text) remember(createKey, id);
    return perform({ kind: "create", allowBackgroundUnderstanding, currentObject, route, mcpGrants, requestId: id, ...(text ? { question: text } : {}), ...(attachment ? { attachment } : {}) });
  }

  function send(mcpGrants?: McpGrant[], route?: Route, currentObject?: CurrentObject, allowBackgroundUnderstanding?: boolean, overrideAnswer?: string): Promise<boolean> {
    const hasOverride = typeof overrideAnswer === "string";
    const answer = (hasOverride ? overrideAnswer : draft?.text)?.trim();
    const parentId = session?.currentTurnId;
    if (!session || session.status !== "ready" || !answer || !parentId || (!hasOverride && draft?.parentId !== parentId) || retryOperation || accountConflict) return Promise.resolve(false);
    return perform({ kind: "answer", allowBackgroundUnderstanding, currentObject, route, mcpGrants, requestId: requestId(), sessionId: session.id, parentId, answer });
  }

  async function cancel(): Promise<boolean> {
    const activeId = sessionRef.current?.id ?? sessionId;
    if (!activeId || cancelling) return false;
    setCancelling(true);
    try {
      const response = await api<{ cancelled: boolean; session: Session }>(`${sessionPath(activeId)}/cancel`, { method: "POST" });
      if (response.session) {
        setSession(readSession(response.session, sessionRef.current));
      }
      const partial = streamingReplyRef.current?.trim();
      if (partial && response.session?.status !== "ready") setInterruptedReply(partial);
      setStreamingReply(undefined);
      setProgressLabel(undefined);
      setLiveToolSteps([]);
      return response.cancelled;
    } catch (error) {
      setProblem({ source: "write", message: formatLearnerError(error, "暂时无法停止生成，请稍后再试。") });
      return false;
    } finally {
      setCancelling(false);
    }
  }

  function editDraft(text: string) {
    if (!session?.currentTurnId) return;
    setDraft({ text, parentId: session.currentTurnId });
    if (draftStorageKey) remember(draftStorageKey, text || null);
    setConflict(false);
  }

  function retry() {
    if (retryOperation) void perform(retryOperation);
    else if (problem?.source === "write" && !sessionId) void start();
    else {
      setProblem(undefined);
      setRefresh((current) => current + 1);
    }
  }

  return {
    sessionId,
    session: visibleSession,
    mountsConfirmed: Boolean(permissions),
    applySnapshot,
    draft: draft?.text ?? "",
    outdatedDraft: Boolean(draft?.text.trim() && draft.parentId !== session?.currentTurnId),
    editDraft,
    conflict,
    refreshingConflict,
    invalidated,
    busy,
    cancelling,
    sendingAnswer,
    streamingReply,
    interruptedReply,
    clearInterruptedReply: () => setInterruptedReply(undefined),
    thinkingText,
    liveToolSteps,
    progressLabel,
    reconnecting,
    retryOperation,
    reload: () => setRefresh(n => n + 1),
    accountConflict,
    problem,
    start,
    send,
    cancel,
    retry,
  };
}

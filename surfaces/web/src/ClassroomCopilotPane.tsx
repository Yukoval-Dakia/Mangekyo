import { useInteractionHistory } from './use-interaction-history';
import { useAbandonInteraction } from './use-abandon-interaction';
import { LEAVE_SPACE_HINT, useLeaveSpaceGate } from './shell/dialogue-pacing';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Interaction, InteractionReceipts } from './presentation/mkx/Interaction';
import { api, ApiError, sessionEvents, sessionPath, type Session, type SessionEvent, type Turn } from './api';
import { chatClassroom, handoutDraftKey, type Classroom, type HandoutBlock } from './classroom-contract';
import { subscribeDeletionWatermark } from './deletion-watermark';
import { Dictation } from './classroom-voice';
import type { useConversation } from './conversation';
import type { ApplySnapshot } from './presentation/TurnArtifact';
import { EMPTY_MOUNTS, formatCopilotQuote, PendingThreadTurn, ThreadTurn } from './shell/CompanionThreadParts';
import { InlineGloss } from './shell/InlineGloss';
import MathText from './math-text';
import {
  FOCUS_CLASSROOM_COPILOT_EVENT, type FocusClassroomCopilotDetail, type SpoilerShieldState,
} from './shell/desk-lens-events';
import { SpoilerShieldBanner } from './shell/DeskLens';
import {
  applyDeltaChunk, parseActivityEvent, parseDeltaEvent, progressDeltaState, reconcileProgressText, upsertToolStep,
  type DeltaState, type LiveToolStep,
} from './stream-delta';
import { Banner, Button, Chip, isImeComposing, SurfaceCard } from './ui';
import { createSessionStream, type SessionStream } from './ui/session-stream';

const QUICK_ASKS = ['换一个更直观的例子再讲一遍', '这部分我懂了，跳过后面的讲解', '在这里补一小段反例或易错点'] as const;
const PHASE_LABELS: Record<NonNullable<SessionEvent['phase']>, string> = {
  queued: '随堂讲师已收到，准备回复…', thinking: '随堂讲师正在思考…',
  reading: '随堂讲师正在核对讲义与学习记录…', checking: '随堂讲师正在核对本轮引导…', replying: '随堂讲师正在回复…',
};
const NOOP_SNAPSHOT: ApplySnapshot = () => {};
type CopilotLive = { text: string; notice: string; steps: readonly LiveToolStep[]; user: string };
const EMPTY_LIVE: CopilotLive = { text: '', notice: '', steps: [], user: '' };
type TurnProgress = {
  turnId: string; delta: DeltaState | undefined; phase: SessionEvent['phase']; prompt?: SessionEvent['prompt'];
};

export function stripClassroomPromptPrefixes(raw: string): string {
  return raw.replace(/^(?:\[(?:当前聚焦讲义块 |防剧透护栏：|可原地改写的未呈现块：)[^\n]*\]\n)+/, '');
}

export function parseCopilotSessionEvent(raw: string, expectedSessionId: string): SessionEvent | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const ev = parsed as Partial<SessionEvent>;
  return ev.session?.id === expectedSessionId && typeof ev.session.currentTurnId === 'string' ? (ev as SessionEvent) : undefined;
}

export function processCopilotActivityEvent(
  raw: string, activeTurnId: string | undefined, prevSteps: readonly LiveToolStep[], stream?: SessionStream,
): {
  readonly handled: boolean; readonly steps: readonly LiveToolStep[];
  readonly notice?: string | undefined; readonly handoutMutated: boolean;
} {
  const item = parseActivityEvent(raw);
  const handoutMutated = item?.kind === 'tool' && item.step.name === 'edit_handout_blocks' && item.step.status === 'done';
  if (!item || item.turnId !== activeTurnId || stream?.isRetired(item.turnId)) {
    return { handled: false, steps: prevSteps, handoutMutated };
  }
  if (item.kind === 'thinking') return { handled: true, steps: prevSteps, notice: PHASE_LABELS.thinking, handoutMutated: false };
  if (item.kind !== 'tool') return { handled: true, steps: prevSteps, handoutMutated: false };
  const steps = upsertToolStep(prevSteps, item.step);
  if (item.step.name !== 'edit_handout_blocks') return { handled: true, steps, notice: item.step.label, handoutMutated: false };
  const notice = item.step.status === 'running' ? '随堂讲师正在原地调整后续未呈现讲义块…'
    : item.step.status === 'done' ? item.step.summary || '已原地更新后续未呈现讲义块' : '讲义修订未能生效，保留原讲义';
  return { handled: true, steps, notice, handoutMutated };
}

export interface ClassroomCopilotPaneProps {
  readonly room: Classroom; readonly focusedBlock: HandoutBlock | null; readonly prefillPrompt?: string | undefined;
  readonly onClearPrefill?: () => void; readonly onClearFocus: () => void; readonly onHandoutUpdated: () => void;
}

type Draft = { id: number; input: string; quote: string; error: string; attempt?: { input: string } };
const emptyDraft: Draft = { id: 0, input: '', quote: '', error: '' };

export function ClassroomCopilotPane(props: ClassroomCopilotPaneProps) {
  return <CopilotSession key={JSON.stringify([props.room.id, props.room.sessionId])} {...props} />;
}

function CopilotSession({
  room, focusedBlock, prefillPrompt, onClearPrefill, onClearFocus, onHandoutUpdated,
}: ClassroomCopilotPaneProps) {
  const archived = room.status === 'archived' || Boolean(room.handout?.archivedSnapshot);
  const [loaded, setLoaded] = useState<Session>();
  const [historyFailed, setHistoryFailed] = useState(false);
  const activeTurnRef = useRef<string | undefined>(undefined);
  const deltaState = useRef<DeltaState | undefined>(undefined);
  const candidate = useRef<TurnProgress | undefined>(undefined);
  const current = loaded?.id === room.sessionId ? loaded : undefined;
  // 旧快照仍可提供历史，但其待答回执不能挂到新一轮。
  const session = current?.status === 'pending' && current.currentTurnId !== activeTurnRef.current
    ? { ...current, currentTurnId: null } : current;
  const turns = session?.turns;
  const [live, setLive] = useState<CopilotLive>(EMPTY_LIVE);
  const scope = focusedBlock ? handoutDraftKey(focusedBlock, room.handout) : '';
  // 讲义改写后以独立序号保留本人文字，不再持有旧题面键或引用。
  const sequence = useRef(0);
  const [drafts, setDrafts] = useState(() => new Map<string | number, Draft>());
  const previous = [...drafts].flatMap(([key, value]) => typeof key === 'number' ? [value] : []);
  const draft = drafts.get(scope) ?? emptyDraft;
  const { input, quote, error } = draft;
  const quotePreview = useMemo(() => (quote ? formatCopilotQuote(quote) : undefined), [quote]);
  const message = [quote && `引用提示：${quote}`, input.trim()].filter(Boolean).join('\n\n');
  const access = useRef(0);
  const stream = useRef<SessionStream | undefined>(undefined);
  const [streamVersion, setStreamVersion] = useState(0);
  const pacing = useLeaveSpaceGate(scope, Boolean(input.trim()));
  // 仅在当前草稿已清空时重置。发送失败或另一段收到回执时保留本段的编辑节拍。
  useEffect(() => {
    if (draft === emptyDraft) pacing.reset();
  }, [draft]);
  const [incoming, setPrompt] = useState<SessionEvent['prompt']>();
  const sending = Boolean(draft.attempt && !error);
  const sent = useRef(0);
  const paneRef = useRef<HTMLElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const latestLoadedTurnRef = useRef<string | undefined>(undefined);
  const readNumber = useRef(0);
  const liveStepsRef = useRef<readonly LiveToolStep[]>([]);

  // 只有发送回执或会话快照能确认换轮。确认前暂存一轮进度和紧随其后的交互题。
  const activateTurn = useCallback((turnId: string | undefined) => {
    const prior = activeTurnRef.current;
    if (turnId && prior === turnId) return;
    if (prior) stream.current?.retire(prior);
    activeTurnRef.current = turnId;
    liveStepsRef.current = [];
    const queued = turnId && candidate.current?.turnId === turnId ? candidate.current : undefined;
    if (turnId) candidate.current = undefined;
    deltaState.current = queued?.delta;
    setPrompt(queued?.prompt);
    setLive(queued ? {
      ...EMPTY_LIVE, text: queued.delta?.text ?? '', notice: queued.phase ? PHASE_LABELS[queued.phase] : '',
    } : EMPTY_LIVE);
  }, []);

  const edit = useCallback((patch: Partial<Draft>) => {
    const id = ++sequence.current;
    setDrafts(prev => {
      const current = prev.get(scope) ?? { ...emptyDraft, id };
      const edited = { ...current, error: '', ...patch };
      if (current?.error) delete edited.attempt;
      return new Map(prev).set(scope, edited);
    });
  }, [scope]);

  const revokeQuotes = useCallback(() => {
    access.current++;
    ++readNumber.current;
    stream.current?.terminate();
    setLoaded(undefined);
    setHistoryFailed(false);
    setPrompt(undefined);
    liveStepsRef.current = [];
    latestLoadedTurnRef.current = undefined;
    activeTurnRef.current = undefined;
    candidate.current = undefined;
    deltaState.current = undefined;
    setLive(EMPTY_LIVE);
    setDrafts(prev => new Map([...prev].map(([key, value]) => [key, {
      ...value, quote: '', error: value.error || (value.attempt ? '访问状态已变化，无法确认发送结果。' : ''),
    }])));
  }, []);

  useLayoutEffect(() => {
    const valid = new Set(room.handout?.blocks.map(block => handoutDraftKey(block, room.handout)));
    valid.add('');
    setDrafts(prev => {
      if (archived) return new Map();
      const next = new Map(prev);
      for (const [key, value] of prev) {
        if (typeof key === 'number' || valid.has(key)) continue;
        next.delete(key);
        if (value.input || value.attempt) next.set(value.id, { ...value, quote: '' });
      }
      return next;
    });
  }, [archived, room.handout]);

  const cite = useCallback((text: string) => {
    edit({ quote: text });
    composerRef.current?.focus();
  }, [edit]);

  useLayoutEffect(() => {
    if (!prefillPrompt || archived || !focusedBlock) return;
    cite(prefillPrompt);
    onClearPrefill?.();
  }, [archived, cite, focusedBlock, prefillPrompt, onClearPrefill]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onFocusCopilot = (event: Event) => {
      const detail = (event as CustomEvent<FocusClassroomCopilotDetail | undefined>).detail;
      paneRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      if (archived) return;
      const prompt = detail?.prompt?.trim();
      const quoteText = detail?.quote?.trim();
      if (prompt || quoteText) {
        setDrafts(prev => {
          const existing = prev.get(scope) ?? { ...emptyDraft, id: ++sequence.current };
          if (existing.attempt && !existing.error) return prev;
          const nextQuote = !existing.quote && quoteText ? quoteText.slice(0, 600) : existing.quote;
          const nextInput = prompt
            ? (existing.input.trim() ? `${existing.input.trim()}\n${prompt}` : prompt).slice(0, 2000)
            : existing.input;
          if (nextQuote === existing.quote && nextInput === existing.input) return prev;
          const edited = { ...existing, error: '', quote: nextQuote, input: nextInput };
          if (existing.error) delete edited.attempt;
          return new Map(prev).set(scope, edited);
        });
      }
      composerRef.current?.focus();
    };
    window.addEventListener(FOCUS_CLASSROOM_COPILOT_EVENT, onFocusCopilot);
    return () => window.removeEventListener(FOCUS_CLASSROOM_COPILOT_EVENT, onFocusCopilot);
  }, [archived, scope]);

  const loadTurns = useCallback(async (signal?: AbortSignal, acknowledged?: string) => {
    const request = ++readNumber.current;
    const activeAtRead = activeTurnRef.current;
    const stale = () => signal?.aborted || request !== readNumber.current;
    try {
      const data = await api<Session>(sessionPath(room.sessionId), { ...(signal ? { signal } : {}), cache: 'no-store' });
      if (stale()) return;
      if (data.id !== room.sessionId) throw new Error('会话不匹配');
      const turn = data.currentTurnId ?? (data.status === 'pending' ? undefined : data.turns.at(-1)?.turnId);
      // 迟到回执的轮次可能尚未写进历史，只让服务端确认仍待答的轮次继续显示。
      if (acknowledged && turn && acknowledged !== turn) {
        stream.current?.retire(acknowledged);
        if (activeTurnRef.current === acknowledged) activateTurn(undefined);
      }
      // 新轮可能直接完成，没有待答帧。历史已收录的旧轮不再保留流式气泡。
      for (const row of data.turns) {
        if (!row.turnId || (data.status === 'pending' && row.turnId === turn)) continue;
        stream.current?.retire(row.turnId);
        if (row.turnId === activeTurnRef.current) activateTurn(undefined);
      }
      if (data.status === 'pending' && turn && !stream.current?.isRetired(turn) &&
          (!activeTurnRef.current || candidate.current?.turnId === turn)) {
        activateTurn(turn);
      }
      setLoaded(data);
      setHistoryFailed(false);
      if (data.status !== 'pending' && turn) {
        stream.current?.retire(turn);
        // 历史不含尚未收到反馈的旧轮。新终态也结束读前的待答，但不能清掉读期间新确认的轮次。
        const superseded = activeAtRead && activeAtRead === activeTurnRef.current && turn !== latestLoadedTurnRef.current;
        if (turn === activeTurnRef.current || superseded) activateTurn(undefined);
      }
      latestLoadedTurnRef.current = data.status === 'pending' ? undefined : turn;
    } catch (error) {
      if (stale()) return;
      if (error instanceof ApiError && [401, 403, 404, 409, 410].includes(error.status)) {
        revokeQuotes();
      } else setHistoryFailed(true);
    }
  }, [room.sessionId, revokeQuotes, activateTurn]);

  useEffect(() => subscribeDeletionWatermark(() => {
    revokeQuotes();
    onHandoutUpdated();
    setStreamVersion(v => v + 1);
  }, true), [onHandoutUpdated, revokeQuotes]);

  useEffect(() => {
    const controller = new AbortController();
    void loadTurns(controller.signal);
    if (archived) return () => controller.abort();
    let checking: string | undefined;
    const lifecycle = createSessionStream({
      open: () => sessionEvents(room.sessionId, [], { includeMounts: true }),
      reconnectDelayMs: 2000,
      attach(_stream, listen) {
        const readTurnUpdate = (raw: string) => {
          const update = parseCopilotSessionEvent(raw, room.sessionId);
          const turnId = update?.session.currentTurnId;
          return update && turnId && !lifecycle.isRetired(turnId) ? { update, turnId } : undefined;
        };
        listen('interaction_prompt', ev => {
          const hit = readTurnUpdate(ev.data);
          if (!hit) return;
          if (activeTurnRef.current === hit.turnId) {
            deltaState.current = undefined;
            setLive(prev => (prev.text ? { ...prev, text: '' } : prev));
            setPrompt(hit.update.prompt);
          } else if (candidate.current?.turnId === hit.turnId) {
            candidate.current.delta = undefined;
            candidate.current.prompt = hit.update.prompt;
          }
        });
        listen('progress', ev => {
          const hit = readTurnUpdate(ev.data);
          if (!hit || hit.update.session.status !== 'pending') return;
          const { update, turnId } = hit;
          const active = activeTurnRef.current === turnId;
          const previous = active ? deltaState.current : candidate.current?.delta;
          const prior = previous?.turnId === turnId ? previous : undefined;
          const text = reconcileProgressText(prior, update.message);
          const delta = prior && text !== undefined ? { ...prior, text } : progressDeltaState(turnId, text);
          if (!active) {
            candidate.current = { turnId, delta, phase: update.phase };
            if (checking !== turnId) {
              checking = turnId;
              void loadTurns(controller.signal).finally(() => {
                if (checking === turnId) checking = undefined;
              });
            }
            return;
          }
          setPrompt(undefined);
          deltaState.current = delta;
          setLive(prev => ({
            ...prev, text: text ?? '',
            ...(update.phase ? { notice: PHASE_LABELS[update.phase] } : {}),
          }));
        });
        listen('delta', ev => {
          const chunk = parseDeltaEvent(ev.data);
          // 增量和工具帧只补充已确认的当前轮，不能自行开启一轮。
          if (!chunk || lifecycle.isRetired(chunk.turnId)) return;
          if (chunk.turnId !== activeTurnRef.current) {
            const queued = candidate.current;
            if (queued?.turnId === chunk.turnId) queued.delta = applyDeltaChunk(queued.delta, chunk, queued.turnId);
            return;
          }
          const next = applyDeltaChunk(deltaState.current, chunk, activeTurnRef.current);
          if (!next || next === deltaState.current) return;
          deltaState.current = next;
          setLive(prev => ({ ...prev, text: next.text }));
        });
        listen('activity', ev => {
          const result = processCopilotActivityEvent(ev.data, activeTurnRef.current, liveStepsRef.current, lifecycle);
          if (result.handoutMutated) onHandoutUpdated();
          if (!result.handled) return;
          liveStepsRef.current = result.steps;
          setLive(prev => ({ ...prev, steps: result.steps, ...(result.notice ? { notice: result.notice } : {}) }));
        });
        listen('complete', ev => {
          // 退役只阻止旧轮修改当前气泡。迟到的完成事件仍须回读历史和讲义。
          const turnId = parseCopilotSessionEvent(ev.data, room.sessionId)?.session.currentTurnId;
          if (!turnId) return;
          lifecycle.retire(turnId);
          const wasActive = activeTurnRef.current === turnId;
          if (candidate.current?.turnId === turnId) candidate.current = undefined;
          if (wasActive) activateTurn(undefined);
          if (wasActive || turnId !== latestLoadedTurnRef.current) {
            void loadTurns(controller.signal);
            onHandoutUpdated();
          }
        });
        listen('session-error', revokeQuotes);
      },
    });
    stream.current = lifecycle;
    lifecycle.start();
    return () => {
      lifecycle.dispose();
      stream.current = undefined;
      controller.abort();
    };
  }, [archived, loadTurns, onHandoutUpdated, revokeQuotes, room.sessionId, activateTurn, streamVersion]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' });
  }, [turns?.length, live.text, live.user, incoming]);

  async function submitMessage() {
    if (!message || sending || archived) return;
    const generation = access.current;
    const order = ++sent.current;
    // 继续编辑会保留请求标识。失败只提示原段，成功只清除本人未改动的那一版。
    const submitted = { ...draft, error: '', attempt: { input } };
    setDrafts(prev => new Map(prev).set(scope, submitted));
    const settle = (failure?: string) => setDrafts(prev => {
      const key = prev.has(submitted.id) ? submitted.id : scope;
      const current = prev.get(key);
      if (!current || current.attempt !== submitted.attempt) return prev;
      const next = new Map(prev);
      if (failure) next.set(key, { ...current, error: failure });
      else if (current === submitted || (key === submitted.id && (!current.input || current.input === input))) next.delete(key);
      else {
        const { attempt: _sent, ...edited } = current;
        next.set(key, edited);
      }
      return next;
    });
    try {
      const res = await chatClassroom(room.id, message, focusedBlock?.id, pacing.metadata());
      if (generation !== access.current) return;
      if (!res?.turnId || res.classroom?.id !== room.id || res.classroom.sessionId !== room.sessionId) {
        throw new Error('暂时无法确认这条追问是否已发送。');
      }
      settle();
      // 只有最后发起且尚未结束的一轮可直接显示待答。其他回执仅核对历史，
      // 也覆盖 complete 先到但第一次回读失败的情况。
      if (order !== sent.current || stream.current?.isRetired(res.turnId)) {
        if (latestLoadedTurnRef.current !== res.turnId) void loadTurns(undefined, res.turnId);
        return;
      }
      if (stream.current?.isClosed()) setStreamVersion(v => v + 1);
      activateTurn(res.turnId);
      setLive(prev => ({ ...prev, notice: prev.notice || PHASE_LABELS.queued, user: message }));
    } catch (err) {
      if (generation !== access.current) return;
      settle(err instanceof Error && err.message ? err.message : '发送追问失败，请稍后重试。');
      if (err instanceof ApiError && [401, 403, 404, 410].includes(err.status)) {
        revokeQuotes();
        onHandoutUpdated();
      }
    }
  }

  const { prompt, finish, byTurn, waiting } = useInteractionHistory(room.sessionId, activeTurnRef.current, session, incoming);
  const chatTurns = useMemo<Turn[]>(() => (turns ?? []).flatMap(t => {
    if (t.turnId && byTurn.has(t.turnId)) return t;
    const isOpeningTurn = Boolean(t.turnId && t.turnId === room.sessionId);
    if (!t.message && (!t.turnId || isOpeningTurn)) return [];
    if (t.turnId && !isOpeningTurn && t.answer && t.action !== 'reply_unavailable') {
      return { ...t, answer: stripClassroomPromptPrefixes(t.answer) };
    }
    const { answer: _dropped, ...rest } = t;
    return rest;
  }), [turns, byTurn, room.sessionId]);
  useAbandonInteraction(archived ? null : room.sessionId, prompt ? activeTurnRef.current : undefined);
  const interactionCards = <>
    <InteractionReceipts items={waiting} />
    {!archived && prompt && <Interaction key={prompt.checkId} prompt={prompt} onDone={finish} />}
  </>;
  const runningTool = live.steps.find(step => step.status === 'running') ?? live.steps.at(-1);
  const liveLabel = runningTool?.name === 'edit_handout_blocks' && runningTool.status === 'running'
    ? '随堂讲师正在原地调整后续未呈现讲义块…' : live.notice;
  const pendingAnswer = session?.status === 'pending' && session.currentTurnId === activeTurnRef.current
    ? session.pendingAnswer : undefined;
  const hasReceipt = session?.interactionReceipts?.some(receipt => receipt.turnId === session.currentTurnId);
  const pendingUser = live.user ||
    (pendingAnswer && !hasReceipt ? stripClassroomPromptPrefixes(pendingAnswer) : pendingAnswer) || undefined;
  const hasPending = Boolean(pendingUser || liveLabel || live.text);
  const reloadTurns = useCallback(() => { void loadTurns(); }, [loadTurns]);
  const pendingChat = useMemo(() => ({
    sessionId: room.sessionId,
    session: { status: 'pending', currentTurnId: activeTurnRef.current ?? 'live', pendingAnswer: pendingUser },
    sendingAnswer: live.user || undefined, streamingReply: live.text || undefined,
    liveToolSteps: live.steps, progressLabel: liveLabel || undefined, applySnapshot: NOOP_SNAPSHOT,
  }) as unknown as ReturnType<typeof useConversation>, [room.sessionId, live.user, live.text, live.steps, liveLabel, pendingUser]);
  const hasUnanswered = !archived && (
    room.handout?.blocks.some(b => b.kind === 'question' && b.status !== 'answered' && b.status !== 'skipped') ?? false
  );
  const spoilerShield: SpoilerShieldState = hasUnanswered
    ? { active: true, label: '答题前只给提示，不直接透答案' } : { active: false };

  return (
    <aside ref={paneRef} className="classroom-copilot-pane" aria-label="随堂 AI 讲师"
      data-copilot-surface="classroom" data-spoiler-shield={spoilerShield.active ? 'true' : undefined}>
      <SurfaceCard tone="low" pad="compact" className="classroom-copilot-card">
        <div className="desk-lens-copilot-top">
          <header className="classroom-copilot-head desk-lens-copilot-head">
            <div><strong>随堂 AI 讲师</strong><p className="classroom-inline-hint">随时追问或调整讲义。课堂对话不会预约练习。</p></div>
            {archived && <Chip tone="neutral">已归档</Chip>}
          </header>
          <SpoilerShieldBanner shield={spoilerShield} />
          {focusedBlock && !archived && (
            <div className="classroom-focus-pill" role="status">
              <span>聚焦：{focusedBlock.title}</span>
              <button type="button" onClick={onClearFocus} aria-label="取消聚焦当前段落">×</button>
            </div>
          )}
        </div>
        <div ref={listRef} className="classroom-copilot-messages">
          {session && !hasUnanswered && <InlineGloss key={session.id} session={session} thread={listRef} />}
          {chatTurns.length === 0 && !hasPending && !prompt && !waiting.length ? (
            <p className="classroom-copilot-empty">
              讲义里的段落、练习题和图解都可以问我。告诉我哪里卡住了，或者哪些内容可以跳过。
            </p>
          ) : (
            <ol className="drawer-thread">
              {chatTurns.map((turn, idx) => (
                <ThreadTurn key={turn.turnId ?? idx} variant="drawer" turn={turn} sessionId={room.sessionId}
                  interactions={turn.turnId && byTurn.has(turn.turnId) && <InteractionReceipts items={byTurn.get(turn.turnId)} />}
                  mounts={EMPTY_MOUNTS} applySnapshot={NOOP_SNAPSHOT} reload={reloadTurns} />
              ))}
              {!hasPending && (prompt || waiting.length > 0) && <li className="drawer-turn">{interactionCards}</li>}
              {hasPending && (
                <PendingThreadTurn variant="drawer" chat={pendingChat}
                  interactions={interactionCards}
                  progress={liveLabel || PHASE_LABELS.thinking} pendingMounts={EMPTY_MOUNTS} />
              )}
            </ol>
          )}
        </div>
        {!archived && previous.length > 0 && <details className="classroom-previous-drafts">
          <summary>讲义已更新 · 查看旧段追问（{previous.length}）{previous.some(d => d.error) && ' · 有发送异常'}</summary>
          <p>旧引用已移除。可复制自己的文字，不会随当前问题发送。</p>
          {previous.map(d => <section key={d.id}>
            {d.error ? <Banner tone="danger">{d.error}</Banner> : d.attempt && <p>等待发送回执…</p>}
            {d.attempt?.input && d.attempt.input !== d.input && <p>提交时的文字：{d.attempt.input}</p>}
            {d.input && <p>{d.input}</p>}
            {(!d.attempt || d.error) && <Button variant="text" size="sm" onClick={() => setDrafts(prev => {
              const next = new Map(prev);
              next.delete(d.id);
              return next;
            })}>丢弃旧稿</Button>}
          </section>)}
        </details>}
        {historyFailed && <Banner tone="amber" className="classroom-history-error"
          action={<Button size="sm" onClick={reloadTurns}>重新读取</Button>}>
          暂时无法更新对话记录。请重新读取，无需重复发送追问。
        </Banner>}
        {error && <Banner tone="danger">{error}</Banner>}
        {!archived && (
          <form className="classroom-copilot-form" onSubmit={(e: FormEvent) => {
            e.preventDefault();
            void submitMessage();
          }}>
            <div className="classroom-quick" role="group" aria-label="快捷插话">
              {QUICK_ASKS.map(q => (
                <Chip key={q} selected={quote === q} onClick={() => cite(q)}>{q}</Chip>
              ))}
            </div>
            {quote && quotePreview && (
              <div className="classroom-copilot-quote" role="group" aria-label="随追问发送的引用">
                <div><strong>{quotePreview.badge ? `引用提示 · ${quotePreview.badge}` : '引用提示'}</strong>
                  <Button variant="text" size="sm" onClick={() => edit({ quote: '' })}>移除引用</Button>
                </div>
                <blockquote><MathText text={quotePreview.text} /></blockquote>
              </div>
            )}
            <textarea
              ref={composerRef} rows={3} maxLength={2000} value={input}
              aria-label={focusedBlock ? `针对「${focusedBlock.title}」向随堂讲师提问` : '向随堂讲师提问或调整后续讲义'}
              placeholder={quote ? '可以补充自己的问题，也可以直接发送引用…'
                : focusedBlock ? `针对「${focusedBlock.title}」插话追问或调整后续讲义…` : '直接插话追问，或让讲师调整后面的讲义…'}
              onChange={e => { pacing.recordEdit(e.target.value.length < input.length); edit({ input: e.target.value }); }}
              onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !isImeComposing(e)) {
                  e.preventDefault();
                  void submitMessage();
                }
              }}
            />
            {!sending && pacing.muted && <p className="companion-leave-space-hint">{LEAVE_SPACE_HINT}</p>}
            <div className="classroom-copilot-foot">
              <Dictation key={scope} append={spoken => edit({ input: [input, spoken].filter(Boolean).join(' ').slice(0, 2000) })} />
              <Button type="submit" variant="filled" size="sm" loading={sending} disabled={sending || !message}>发送</Button>
            </div>
          </form>
        )}
      </SurfaceCard>
    </aside>
  );
}

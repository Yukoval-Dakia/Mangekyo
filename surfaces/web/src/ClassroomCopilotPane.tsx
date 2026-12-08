import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { api, isCarePauseTurn, sessionEvents, sessionPath, type Session, type SessionEvent, type Turn } from './api';
import { chatClassroom, type Classroom, type HandoutBlock } from './classroom-contract';
import { Dictation } from './classroom-voice';
import { Message } from './message';
import { TurnFootnote } from './shell/AgentThinkingSteps';
import {
  applyDeltaChunk, parseActivityEvent, parseDeltaEvent, progressDeltaState, reconcileProgressText, upsertToolStep,
  type DeltaState, type LiveToolStep,
} from './stream-delta';
import { Banner, Button, Chip, isImeComposing, LoadingIndicator, SurfaceCard } from './ui';

const QUICK_ASKS = ['换一个更直观的例子再讲一遍', '后面已经懂了，帮我跳过已会块', '在这里补一小段反例或易错点'] as const;
const PHASE_LABELS: Record<NonNullable<SessionEvent['phase']>, string> = {
  queued: '随堂讲师已收到，准备回复…', thinking: '随堂讲师正在思考…',
  reading: '随堂讲师正在核对讲义与学习记录…', checking: '随堂讲师正在核对本轮引导…', replying: '随堂讲师正在回复…',
};

export function stripClassroomPromptPrefixes(raw: string): string {
  let out = raw;
  while (/^\[[^\]]+\]\n/.test(out)) out = out.replace(/^\[[^\]]+\]\n/, '');
  return out;
}

export function parseCopilotSessionEvent(raw: string, expectedSessionId: string): SessionEvent | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return undefined; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const ev = parsed as Partial<SessionEvent>;
  return ev.session?.id === expectedSessionId && typeof ev.session.currentTurnId === 'string' ? (ev as SessionEvent) : undefined;
}

export function processCopilotActivityEvent(
  raw: string, activeTurnId: string | undefined, prevSteps: readonly LiveToolStep[],
): {
  readonly handled: boolean; readonly steps: readonly LiveToolStep[];
  readonly notice?: string | undefined; readonly handoutMutated: boolean;
} {
  const item = parseActivityEvent(raw);
  if (!item || (activeTurnId && item.turnId !== activeTurnId)) return { handled: false, steps: prevSteps, handoutMutated: false };
  if (item.kind === 'thinking') return { handled: true, steps: prevSteps, notice: PHASE_LABELS.thinking, handoutMutated: false };
  if (item.kind === 'tool') {
    const steps = upsertToolStep(prevSteps, item.step);
    if (item.step.name === 'edit_handout_blocks') {
      const notice = item.step.status === 'running' ? '随堂讲师正在原地调整后续未呈现讲义块…'
        : item.step.status === 'done' ? item.step.summary || '已原地更新后续未呈现讲义块' : '讲义修订未能生效，保留原讲义';
      return { handled: true, steps, notice, handoutMutated: item.step.status === 'done' };
    }
    return { handled: true, steps, notice: item.step.label, handoutMutated: false };
  }
  return { handled: true, steps: prevSteps, handoutMutated: false };
}

export interface ClassroomCopilotPaneProps {
  readonly room: Classroom; readonly focusedBlock: HandoutBlock | null; readonly prefillPrompt?: string | undefined;
  readonly onClearPrefill?: () => void; readonly onClearFocus: () => void; readonly onHandoutUpdated: () => void;
}

export function ClassroomCopilotPane({
  room, focusedBlock, prefillPrompt, onClearPrefill, onClearFocus, onHandoutUpdated,
}: ClassroomCopilotPaneProps) {
  const archived = room.status === 'archived';
  const [turns, setTurns] = useState<Turn[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [toolNotice, setToolNotice] = useState('');
  const [liveSteps, setLiveSteps] = useState<readonly LiveToolStep[]>([]);
  const [optimisticUser, setOptimisticUser] = useState('');
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const activeTurnRef = useRef<string | undefined>(undefined);
  const latestLoadedTurnRef = useRef<string | undefined>(undefined);
  const liveStepsRef = useRef<readonly LiveToolStep[]>([]);
  liveStepsRef.current = liveSteps;

  useEffect(() => {
    if (!prefillPrompt) return;
    setInput(prefillPrompt);
    composerRef.current?.focus();
    onClearPrefill?.();
  }, [prefillPrompt, onClearPrefill]);

  const loadTurns = useCallback(async (signal?: AbortSignal) => {
    try {
      const data = await api<Session>(sessionPath(room.sessionId), { ...(signal ? { signal } : {}), cache: 'no-store' });
      if (signal?.aborted) return;
      const nextTurns = data.turns ?? [];
      setTurns(nextTurns);
      latestLoadedTurnRef.current = data.currentTurnId ?? nextTurns.at(-1)?.turnId;
      if (data.status !== 'pending') setOptimisticUser('');
    } catch { /* ignore transient read errors while SSE remains active */ }
  }, [room.sessionId]);

  useEffect(() => {
    const controller = new AbortController();
    void loadTurns(controller.signal);
    if (archived) return () => controller.abort();
    let source: EventSource | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let deltaState: DeltaState | undefined;
    let terminal = false;
    const retiredTurns = new Set<string>();
    const clearLive = () => {
      deltaState = undefined;
      setStreamingText('');
      setToolNotice('');
      setLiveSteps([]);
    };
    const disconnect = () => {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      source?.close();
      source = undefined;
    };
    const connect = () => {
      disconnect();
      if (controller.signal.aborted || terminal || (typeof document !== 'undefined' && document.visibilityState !== 'visible')) return;
      const stream = sessionEvents(room.sessionId, [], { includeMounts: true });
      source = stream;
      const on = (type: string, fn: (ev: MessageEvent<string>) => void) =>
        stream.addEventListener(type, ev => {
          if (source === stream && !controller.signal.aborted && !terminal) fn(ev as MessageEvent<string>);
        });
      on('progress', ev => {
        const update = parseCopilotSessionEvent(ev.data, room.sessionId);
        const turnId = update?.session.currentTurnId;
        if (!update || update.session.status !== 'pending' || !turnId || retiredTurns.has(turnId)) return;
        if (activeTurnRef.current !== turnId) {
          activeTurnRef.current = turnId;
          deltaState = progressDeltaState(turnId, update.message);
          setLiveSteps([]);
        } else if (update.message !== undefined) {
          const reconciled = reconcileProgressText(deltaState, update.message);
          deltaState = reconciled === undefined ? deltaState : { turnId, lastSeq: deltaState?.lastSeq ?? -1, text: reconciled };
        }
        if (deltaState?.text) setStreamingText(deltaState.text);
        if (update.phase) setToolNotice(PHASE_LABELS[update.phase]);
      });
      on('delta', ev => {
        const chunk = parseDeltaEvent(ev.data);
        if (!chunk || retiredTurns.has(chunk.turnId)) return;
        if (!activeTurnRef.current) activeTurnRef.current = chunk.turnId;
        const next = applyDeltaChunk(deltaState, chunk, activeTurnRef.current);
        if (!next || next === deltaState) return;
        deltaState = next;
        setStreamingText(next.text);
      });
      on('activity', ev => {
        const result = processCopilotActivityEvent(ev.data, activeTurnRef.current, liveStepsRef.current);
        if (!result.handled) return;
        setLiveSteps(result.steps);
        if (result.notice) setToolNotice(result.notice);
        if (result.handoutMutated) onHandoutUpdated();
      });
      on('complete', ev => {
        const update = parseCopilotSessionEvent(ev.data, room.sessionId);
        const turnId = update?.session.currentTurnId;
        if (!update || !turnId || retiredTurns.has(turnId)) return;
        const wasActive = activeTurnRef.current === turnId;
        retiredTurns.add(turnId);
        if (wasActive) activeTurnRef.current = undefined;
        clearLive();
        setOptimisticUser('');
        if (wasActive || turnId !== latestLoadedTurnRef.current) {
          void loadTurns();
          onHandoutUpdated();
        }
      });
      on('session-error', () => {
        terminal = true;
        clearLive();
        disconnect();
      });
      stream.onerror = () => {
        if (source !== stream || controller.signal.aborted || terminal) return;
        disconnect();
        reconnectTimer = setTimeout(connect, 2000);
      };
    };
    const onVisibility = () => (document.visibilityState === 'visible' ? connect() : disconnect());
    connect();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', disconnect);
    window.addEventListener('pageshow', connect);
    return () => {
      terminal = true;
      controller.abort();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', disconnect);
      window.removeEventListener('pageshow', connect);
      disconnect();
    };
  }, [archived, loadTurns, onHandoutUpdated, room.sessionId]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' });
  }, [turns.length, streamingText, optimisticUser]);

  const submitMessage = useCallback(async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || sending || archived) return;
    setSending(true);
    setError('');
    setStreamingText('');
    setLiveSteps([]);
    setToolNotice(PHASE_LABELS.queued);
    setOptimisticUser(trimmed);
    try {
      const res = await chatClassroom(room.id, trimmed, focusedBlock?.id);
      activeTurnRef.current = res.turnId;
      setInput('');
    } catch (err) {
      setOptimisticUser('');
      setToolNotice('');
      setError(err instanceof Error ? err.message : '发送追问失败，请稍后重试。');
    } finally {
      setSending(false);
    }
  }, [archived, focusedBlock?.id, room.id, sending]);

  const chatTurns = turns.filter((t, i) => i > 0 || Boolean(t.message));
  const runningTool = liveSteps.find(step => step.status === 'running') ?? liveSteps.at(-1);
  const liveLabel = runningTool?.name === 'edit_handout_blocks' && runningTool.status === 'running'
    ? '随堂讲师正在原地调整后续未呈现讲义块…' : toolNotice;

  return (
    <aside className="classroom-copilot-pane" aria-label="随堂 AI 讲师">
      <SurfaceCard tone="low" pad="compact" className="classroom-copilot-card">
        <header className="classroom-copilot-head">
          <div>
            <strong>随堂 AI 讲师</strong>
            <p className="classroom-inline-hint">直连本课活讲义，随时插话并原地微调后续未学块</p>
          </div>
          {archived && <Chip tone="neutral">已归档</Chip>}
        </header>
        {focusedBlock && !archived && (
          <div className="classroom-focus-pill" role="status">
            <span>聚焦：{focusedBlock.title}</span>
            <button type="button" onClick={onClearFocus} aria-label="取消聚焦讲义块">×</button>
          </div>
        )}
        <div ref={listRef} className="classroom-copilot-messages">
          {chatTurns.length === 0 && !streamingText && !optimisticUser ? (
            <p className="classroom-copilot-empty">
              左侧讲义的任意段落、真题或交互图解都可以随时发问；告诉我哪里卡住或哪里已会，我会直接帮你重排后面的未学讲义。
            </p>
          ) : chatTurns.map((turn, idx) => (
            <div key={turn.turnId ?? idx} className="classroom-copilot-turn">
              {idx > 0 && turn.answer && <div className="classroom-copilot-user">{stripClassroomPromptPrefixes(turn.answer)}</div>}
              {turn.message && (
                <div className="classroom-copilot-assistant">
                  <Message text={turn.message} />
                  {!isCarePauseTurn(turn) && <TurnFootnote turn={turn} />}
                </div>
              )}
            </div>
          ))}
          {optimisticUser && <div className="classroom-copilot-user">{optimisticUser}</div>}
          {liveLabel && <LoadingIndicator inline label={liveLabel} />}
          {streamingText && <div className="classroom-copilot-assistant is-streaming"><Message text={streamingText} streaming /></div>}
        </div>
        {error && <Banner tone="danger">{error}</Banner>}
        {!archived && (
          <form className="classroom-copilot-form" onSubmit={(e: FormEvent) => {
            e.preventDefault();
            void submitMessage(input);
          }}>
            <div className="classroom-quick" role="group" aria-label="快捷插话">
              {QUICK_ASKS.map(q => (
                <Chip key={q} onClick={() => {
                  setInput(q);
                  composerRef.current?.focus();
                }}>{q}</Chip>
              ))}
            </div>
            <textarea
              ref={composerRef} rows={3} maxLength={2000} value={input} disabled={sending}
              aria-label={focusedBlock ? `针对「${focusedBlock.title}」向随堂讲师提问` : '向随堂讲师提问或调整后续讲义'}
              placeholder={focusedBlock ? `针对「${focusedBlock.title}」插话追问或调整后续讲义…` : '直接插话追问，或让讲师调整后面的未学讲义…'}
              onChange={e => setInput(e.target.value)}
              onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !isImeComposing(e)) {
                  e.preventDefault();
                  void submitMessage(input);
                }
              }}
            />
            <div className="classroom-copilot-foot">
              <Dictation append={spoken => setInput(prev => (prev ? `${prev} ${spoken}` : spoken).slice(0, 2000))} />
              <Button type="submit" variant="filled" size="sm" loading={sending} disabled={sending || !input.trim()}>发送</Button>
            </div>
          </form>
        )}
      </SurfaceCard>
    </aside>
  );
}

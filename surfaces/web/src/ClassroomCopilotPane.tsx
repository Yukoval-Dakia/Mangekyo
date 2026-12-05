import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { api, sessionEvents, sessionPath, type Session, type Turn } from './api';
import { chatClassroom, type Classroom, type HandoutBlock } from './classroom-contract';
import { Dictation } from './classroom-voice';
import { Message } from './message';
import { Banner, Button, Chip, isImeComposing, LoadingIndicator, SurfaceCard } from './ui';

const QUICK_ASKS = [
  '换一个更直观的例子再讲一遍',
  '后面已经懂了，帮我跳过已会块',
  '在这里补一小段反例或易错点',
] as const;

export interface ClassroomCopilotPaneProps {
  readonly room: Classroom;
  readonly focusedBlock: HandoutBlock | null;
  readonly prefillPrompt?: string | undefined;
  readonly onClearPrefill?: () => void;
  readonly onClearFocus: () => void;
  readonly onHandoutUpdated: () => void;
}

export function ClassroomCopilotPane({
  room,
  focusedBlock,
  prefillPrompt,
  onClearPrefill,
  onClearFocus,
  onHandoutUpdated,
}: ClassroomCopilotPaneProps) {
  const archived = room.status === 'archived';
  const [turns, setTurns] = useState<Turn[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [toolNotice, setToolNotice] = useState('');
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!prefillPrompt) return;
    setInput(prefillPrompt);
    composerRef.current?.focus();
    onClearPrefill?.();
  }, [prefillPrompt, onClearPrefill]);

  const loadTurns = useCallback(async (signal?: AbortSignal) => {
    try {
      const data = await api<Session>(sessionPath(room.sessionId), { ...(signal ? { signal } : {}), cache: 'no-store' });
      if (!signal?.aborted) setTurns(data.turns ?? []);
    } catch {
      // Ignore transient poll errors
    }
  }, [room.sessionId]);

  useEffect(() => {
    const controller = new AbortController();
    void loadTurns(controller.signal);
    if (archived) return () => controller.abort();

    const source = sessionEvents(room.sessionId, []);
    source.addEventListener('delta', ev => {
      try {
        const parsed = JSON.parse((ev as MessageEvent<string>).data) as { delta?: string };
        if (typeof parsed.delta === 'string') setStreamingText(prev => prev + parsed.delta);
      } catch { /* ignore */ }
    });
    source.addEventListener('activity', ev => {
      try {
        const parsed = JSON.parse((ev as MessageEvent<string>).data) as { tool?: string; label?: string };
        if (parsed.tool === 'edit_handout_blocks') {
          setToolNotice('随堂讲师正在原地调整后续未呈现讲义块…');
          onHandoutUpdated();
        } else if (parsed.label) {
          setToolNotice(parsed.label);
        }
      } catch { /* ignore */ }
    });
    source.addEventListener('turn', () => {
      setStreamingText('');
      setToolNotice('');
      void loadTurns();
      onHandoutUpdated();
    });
    return () => {
      controller.abort();
      source.close();
    };
  }, [archived, loadTurns, onHandoutUpdated, room.sessionId]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' });
  }, [turns.length, streamingText]);

  const submitMessage = useCallback(async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || sending || archived) return;
    setSending(true);
    setError('');
    setStreamingText('');
    try {
      await chatClassroom(room.id, trimmed, focusedBlock?.id);
      setInput('');
      await loadTurns();
      onHandoutUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : '发送追问失败，请稍后重试。');
    } finally {
      setSending(false);
    }
  }, [archived, focusedBlock?.id, loadTurns, onHandoutUpdated, room.id, sending]);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void submitMessage(input);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !isImeComposing(e)) {
      e.preventDefault();
      void submitMessage(input);
    }
  }

  const chatTurns = turns.filter((t, i) => i > 0 || Boolean(t.message));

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
          {chatTurns.length === 0 && !streamingText ? (
            <p className="classroom-copilot-empty">
              左侧讲义的任意段落、真题或交互图解都可以随时发问；告诉我哪里卡住或哪里已会，我会直接帮你重排后面的未学讲义。
            </p>
          ) : (
            chatTurns.map((turn, idx) => (
              <div key={turn.turnId ?? idx} className="classroom-copilot-turn">
                {idx > 0 && turn.answer && (
                  <div className="classroom-copilot-user">
                    {turn.answer.replace(/^\[[^\]]+\]\n/g, '').replace(/^\[[^\]]+\]\n/g, '')}
                  </div>
                )}
                {turn.message && (
                  <div className="classroom-copilot-assistant">
                    <Message text={turn.message} />
                  </div>
                )}
              </div>
            ))
          )}
          {toolNotice && <LoadingIndicator inline label={toolNotice} />}
          {streamingText && (
            <div className="classroom-copilot-assistant is-streaming">
              <Message text={streamingText} />
            </div>
          )}
        </div>

        {error && <Banner tone="danger">{error}</Banner>}

        {!archived && (
          <form className="classroom-copilot-form" onSubmit={handleSubmit}>
            <div className="classroom-quick" role="group" aria-label="快捷插话">
              {QUICK_ASKS.map(q => (
                <Chip key={q} onClick={() => { setInput(q); composerRef.current?.focus(); }}>{q}</Chip>
              ))}
            </div>
            <textarea
              ref={composerRef}
              rows={3}
              maxLength={2000}
              aria-label={focusedBlock ? `针对「${focusedBlock.title}」向随堂讲师提问` : '向随堂讲师提问或调整后续讲义'}
              value={input}
              disabled={sending}
              placeholder={focusedBlock ? `针对「${focusedBlock.title}」插话追问或调整后续讲义…` : '直接插话追问，或让讲师调整后面的未学讲义…'}
              onChange={e => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
            />
            <div className="classroom-copilot-foot">
              <Dictation append={spoken => setInput(prev => (prev ? `${prev} ${spoken}` : spoken).slice(0, 2000))} />
              <Button type="submit" variant="filled" size="sm" loading={sending} disabled={sending || !input.trim()}>
                发送
              </Button>
            </div>
          </form>
        )}
      </SurfaceCard>
    </aside>
  );
}

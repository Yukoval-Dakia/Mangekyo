import { useState } from 'react';
import { Icon } from '../icons';
import type {
  MemoryActionSpec,
  MemoryItemActions,
  NetworkThread,
} from './types';
import { ThreadPracticeActions } from './ThreadPracticeActions';
import type { KeypointHandlers } from './KeypointsPreviewCard';

const statusLabel: Record<NetworkThread['status'], string> = {
  fragile: '需巩固',
  shaky: '易误判',
  steady: '已稳住',
  unknown: '待摸底',
};

const relationLabel: Record<string, string> = {
  prereq_of: '先修',
  targets_concept: '对应',
  part_of: '属于',
  contrasts_with: '易混',
  related_to: '关联',
};

const verdictMark: Record<string, string> = {
  correct: '✓',
  incorrect: '×',
  partial: '◐',
  unknown: '？',
};
const stageLabel: Record<string, string> = {
  reading: '审题', modeling: '建模', strategy: '方法选择', execution: '计算与执行', expression: '表达',
};

export function memoryReturnHref(href: string) {
  const url = new URL(href, location.origin);
  url.searchParams.set('from', '/me/memory');
  return url.pathname + url.search + url.hash;
}

function AttemptTimeline({ thread }: { thread: NetworkThread }) {
  if (!thread.attempts.length) return <p className="mn-muted">还没有独立作答记录。</p>;
  return (
    <ol className="mn-timeline">
      {thread.attempts.map(attempt => (
        <li key={attempt.ordinal} className={`mn-attempt is-${attempt.verdict}`}>
          <span>第{attempt.ordinal}次</span>
          <span aria-hidden="true">{verdictMark[attempt.verdict]}</span>
          {attempt.href && (
            <a href={memoryReturnHref(attempt.href)}>
              看原题
            </a>
          )}
          {attempt.occurredAt && <time dateTime={attempt.occurredAt}>{attempt.occurredAt.slice(0, 10)}</time>}
          {attempt.errorStage && stageLabel[attempt.errorStage] && <span className="mn-tag">{stageLabel[attempt.errorStage]}</span>}
        </li>
      ))}
    </ol>
  );
}

function ThreadCard({
  thread,
  handlers,
}: {
  thread: NetworkThread;
  handlers: KeypointHandlers;
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [managing, setManaging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [text, setText] = useState('');
  const primary = thread.misconceptions[0];
  const actions = primary ? handlers.hypothesisActions.get(primary.id) : undefined;
  const held = primary ? handlers.heldIds.has(primary.id) : false;

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await task(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : '操作未完成。'); }
    finally { setBusy(false); }
  }

  return (
    <article className={`mn-thread is-${thread.status}`} id={`mn-node-${thread.conceptId}`}>
      <header className="mn-thread-head">
        <h3><a href={memoryReturnHref(`/materials?tab=graph&focus=${encodeURIComponent(thread.conceptId)}`)}>{thread.title}</a></h3>
        <span className={`mn-status-chip is-${thread.status}`}>{statusLabel[thread.status]}</span>
      </header>
      <p className="mn-thread-status">{thread.statusText}</p>
      <AttemptTimeline thread={thread} />
      {primary && (
        <p className="mn-misconception">
          <span className="mn-tag">错因</span>
          {primary.summary}
        </p>
      )}
      {thread.neighbors.length > 0 && (
        <div className="mn-neighbors">
          {thread.neighbors.map(neighbor => (
            <a key={`${neighbor.id}:${neighbor.relation}`} className="mn-neighbor-chip"
              href={neighbor.href ? memoryReturnHref(neighbor.href) : `#mn-node-${neighbor.id}`}>
              {relationLabel[neighbor.relation] ?? '关联'}·{neighbor.title}
            </a>
          ))}
        </div>
      )}
      {!!thread.studyMarks?.length && <div className="mn-neighbors" aria-label="关联标词">
        {thread.studyMarks.map(({ text, href }, index) => <a key={index} className="mn-neighbor-chip" href={memoryReturnHref(href)}>{text}</a>)}
      </div>}
      {!!thread.history?.length && (
        <div className="mn-history">
          <button type="button" className="mn-collapse-toggle" aria-expanded={historyOpen}
            onClick={() => setHistoryOpen(value => !value)}>
            <span>演变记录（{thread.history.length}）</span>
            <span className={`mn-chevron ${historyOpen ? 'is-open' : ''}`}><Icon name="chevron" /></span>
          </button>
          <div className="m3e-collapse" data-open={historyOpen} inert={!historyOpen}>
            <div className="m3e-collapse-inner">
              <ul>
                {thread.history.map((text, index) => <li key={index}>{text}</li>)}
              </ul>
            </div>
          </div>
        </div>
      )}
      <footer className="mn-thread-actions">
        <ThreadPracticeActions thread={thread} />
        {primary && actions && (
          <button type="button" className="text-button" onClick={() => setManaging(value => !value)}>
            管理这条记忆
          </button>
        )}
      </footer>
      {managing && primary && (
        <div className="mn-manage">
          <button type="button" className="text-button" disabled={busy} aria-pressed={held}
            onClick={() => void run(() => handlers.onToggleHold(primary.id, !held))}>
            {held ? '恢复带入' : '暂不带入'}
          </button>
          {actions?.correct && (
            <form className="mn-inline-edit" onSubmit={event => {
              event.preventDefault();
              if (!text.trim()) return;
              void run(async () => {
                await handlers.onCorrect(actions.correct!, text);
                setManaging(false);
              });
            }}>
              <input value={text} onChange={event => setText(event.target.value)} placeholder="改写这条理解" maxLength={120} />
              <button type="submit" className="primary-button" disabled={busy}>更正</button>
            </form>
          )}
          {actions?.forget && (
            <button type="button" className="text-button danger" disabled={busy}
              onClick={() => void run(() => handlers.onForget(actions.forget!, primary.id))}>
              遗忘
            </button>
          )}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </article>
  );
}

export function ThreadCardsSection({
  threads,
  settings,
  ...handlers
}: {
  threads: readonly NetworkThread[];
  settings?: import('../api').Settings | undefined;
  onNavigate?: ((href: string) => void) | undefined;
  heldIds: ReadonlySet<string>;
  hypothesisActions: ReadonlyMap<string, MemoryItemActions>;
  onToggleHold: (id: string, held: boolean) => Promise<void>;
  onCorrect: (spec: MemoryActionSpec, text?: string) => Promise<void>;
  onForget: (spec: MemoryActionSpec, id: string) => Promise<void>;
}) {
  const [mode, setMode] = useState<'threads' | 'list'>('threads');
  const visible = threads.filter(thread => thread.status !== 'unknown');
  return (
    <section className="mn-threads" aria-labelledby="mn-threads-title">
      <div className="mn-section-head">
        <h2 id="mn-threads-title">薄弱与掌握脉络</h2>
        <div className="mn-segmented" role="tablist" aria-label="脉络视图切换">
          <button type="button" role="tab" aria-selected={mode === 'threads'} onClick={() => setMode('threads')}>按脉络看</button>
          <button type="button" role="tab" aria-selected={mode === 'list'} onClick={() => setMode('list')}>按分类清单</button>
        </div>
      </div>
      {mode === 'threads' ? (
        <div className="mn-thread-grid">
          {visible.map(thread => (
            <ThreadCard key={thread.conceptId} thread={thread} handlers={handlers} />
          ))}
          {!visible.length && <p className="mn-empty">还没有形成脉络，先做几道题。</p>}
        </div>
      ) : (
        <ul className="mn-flat-list">
          {(['fragile', 'shaky', 'steady'] as const).map(status => {
            const group = visible.filter(thread => thread.status === status);
            if (!group.length) return null;
            return (
              <li key={status}>
                <h3>{statusLabel[status]}</h3>
                <ul>
                  {group.map(thread => (
                    <li key={thread.conceptId}>
                      <button type="button" className="text-button" onClick={() => {
                        setMode('threads');
                        requestAnimationFrame(() => document.getElementById(`mn-node-${thread.conceptId}`)?.scrollIntoView());
                      }}>{thread.title}</button>
                    </li>
                  ))}
                </ul>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

import { useState } from 'react';
import { Icon } from '../icons';
import { handleInternalLinkClick } from '../shared/safe-navigation';
import { Button, Chip, ConnectedGroup, SurfaceCard, type ChipTone } from '../ui';
import type { KeypointHandlers } from './KeypointsPreviewCard';
import { ThreadPracticeActions } from './ThreadPracticeActions';
import type { NetworkThread } from './types';

type ThreadHandlers = Omit<KeypointHandlers, 'heldIds' | 'sourceLinks'>;

const statusLabel: Record<NetworkThread['status'], string> = {
  fragile: '需巩固',
  shaky: '易混淆',
  steady: '已稳住',
  unknown: '待摸底',
};

const statusTone: Record<NetworkThread['status'], ChipTone> = {
  fragile: 'danger',
  shaky: 'amber',
  steady: 'sage',
  unknown: 'neutral',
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
  reading: '审题',
  modeling: '建模',
  strategy: '方法选择',
  execution: '计算与执行',
  expression: '表达',
};

export function memoryReturnHref(href: string) {
  const url = new URL(href, location.origin);
  url.searchParams.set('from', '/me/memory');
  return url.pathname + url.search + url.hash;
}

function AttemptTimeline({
  thread,
  onNavigate,
}: {
  thread: NetworkThread;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  if (!thread.attempts.length) return <p className="mn-muted">还没有独立作答记录。</p>;
  return (
    <ol className="mn-timeline">
      {thread.attempts.map(attempt => {
        const href = attempt.href ? memoryReturnHref(attempt.href) : undefined;
        return (
          <li key={attempt.ordinal} className={`mn-attempt is-${attempt.verdict}`}>
            <span>第{attempt.ordinal}次</span>
            <span aria-hidden="true">{verdictMark[attempt.verdict]}</span>
            {href && (
              <a
                href={href}
                onClick={e => { if (onNavigate) handleInternalLinkClick(e, href, onNavigate, false); }}
              >
                看原题
              </a>
            )}
            {attempt.occurredAt && <time dateTime={attempt.occurredAt}>{attempt.occurredAt.slice(0, 10)}</time>}
            {attempt.errorStage && stageLabel[attempt.errorStage] && (
              <span className="mn-tag">{stageLabel[attempt.errorStage]}</span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function ThreadCard({ thread, handlers }: { thread: NetworkThread; handlers: ThreadHandlers }) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [moreMisconceptions, setMoreMisconceptions] = useState(false);
  const [managing, setManaging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [text, setText] = useState('');
  const primary = thread.misconceptions[0];
  const extras = thread.misconceptions.slice(1);
  const actions = primary ? handlers.hypothesisActions.get(primary.id) : undefined;
  const held = primary?.held ?? false;
  const graphHref = memoryReturnHref(`/materials?tab=graph&focus=${encodeURIComponent(thread.conceptId)}`);

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await task(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : '操作未完成。'); }
    finally { setBusy(false); }
  }

  return (
    <SurfaceCard as="article" className={`mn-thread is-${thread.status}`} id={`mn-node-${thread.conceptId}`}>
      <header className="mn-thread-head">
        <h3>
          <a
            href={graphHref}
            onClick={e => { if (handlers.onNavigate) handleInternalLinkClick(e, graphHref, handlers.onNavigate, false); }}
          >
            {thread.title}
          </a>
        </h3>
        <Chip tone={statusTone[thread.status]}>{statusLabel[thread.status]}</Chip>
      </header>
      <p className="mn-thread-status">{thread.statusText}</p>
      <AttemptTimeline thread={thread} onNavigate={handlers.onNavigate} />
      {primary && (
        <div className="mn-misconception-wrap">
          <p className="mn-misconception">
            <span className="mn-tag">错因</span>
            <span>{primary.summary}</span>
          </p>
          {extras.length > 0 && (
            <>
              <button
                type="button"
                className="mn-collapse-toggle"
                aria-expanded={moreMisconceptions}
                onClick={() => setMoreMisconceptions(v => !v)}
              >
                <span>{moreMisconceptions ? '收起其余错因' : `+ 另有 ${extras.length} 条错因`}</span>
              </button>
              {moreMisconceptions && (
                <ul className="mn-extra-misconceptions">
                  {extras.map(item => <li key={item.id}>{item.summary}</li>)}
                </ul>
              )}
            </>
          )}
        </div>
      )}
      {thread.neighbors.length > 0 && (
        <div className="mn-neighbors">
          {thread.neighbors.map(neighbor => {
            const href = neighbor.href ? memoryReturnHref(neighbor.href) : `#mn-node-${neighbor.id}`;
            return (
              <a
                key={`${neighbor.id}:${neighbor.relation}`}
                className="mn-neighbor-chip"
                href={href}
                onClick={e => {
                  if (!href.startsWith('#') && handlers.onNavigate) {
                    handleInternalLinkClick(e, href, handlers.onNavigate, false);
                  }
                }}
              >
                {relationLabel[neighbor.relation] ?? '关联'}·{neighbor.title}
              </a>
            );
          })}
        </div>
      )}
      {!!thread.studyMarks?.length && (
        <div className="mn-neighbors" aria-label="关联标词">
          {thread.studyMarks.map(({ text: markText, href }, index) => {
            const target = memoryReturnHref(href);
            return (
              <a
                key={index}
                className="mn-neighbor-chip"
                href={target}
                onClick={e => { if (handlers.onNavigate) handleInternalLinkClick(e, target, handlers.onNavigate, false); }}
              >
                {markText}
              </a>
            );
          })}
        </div>
      )}
      {!!thread.history?.length && (
        <div className="mn-history">
          <button
            type="button"
            className="mn-collapse-toggle"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen(value => !value)}
          >
            <span>演变记录（{thread.history.length}）</span>
            <span className={`mn-chevron ${historyOpen ? 'is-open' : ''}`}><Icon name="chevron" /></span>
          </button>
          <div className="m3e-collapse" data-open={historyOpen} inert={!historyOpen}>
            <div className="m3e-collapse-inner">
              <ul>
                {thread.history.map((line, index) => <li key={index}>{line}</li>)}
              </ul>
            </div>
          </div>
        </div>
      )}
      <footer className="mn-thread-actions">
        <ThreadPracticeActions thread={thread} onNavigate={handlers.onNavigate} />
        {primary && actions && (
          <Button
            variant="text"
            size="sm"
            aria-expanded={managing}
            onClick={() => {
              if (!managing) { setText(primary.summary); setError(''); }
              setManaging(value => !value);
            }}
          >
            管理这条记忆
          </Button>
        )}
      </footer>
      {managing && primary && (
        <div className="mn-manage">
          <div className="mn-manage-row">
            {handlers.onMasteredMute && !held && (
              <Button
                variant="tonal"
                size="sm"
                disabled={busy}
                onClick={() => void run(async () => { await handlers.onMasteredMute!(primary.id); setManaging(false); })}
              >
                我已经会了
              </Button>
            )}
            {actions?.toggleSticky && handlers.onToggleSticky && (
              <Button
                variant="text"
                size="sm"
                disabled={busy}
                onClick={() => void run(() => handlers.onToggleSticky!(actions.toggleSticky!))}
              >
                {actions.toggleSticky.body.sticky ? '🔒 锁定' : '🔓 解锁'}
              </Button>
            )}
            <Button
              variant="text"
              size="sm"
              disabled={busy}
              aria-pressed={held}
              onClick={() => void run(() => handlers.onToggleHold(primary.id, !held))}
            >
              {held ? '恢复带入' : '🚫 暂不带入'}
            </Button>
            {actions?.forget && (
              <Button
                variant="text"
                size="sm"
                className="mn-danger-link"
                disabled={busy}
                onClick={() => void run(() => handlers.onForget(actions.forget!, primary.id))}
              >
                记错了
              </Button>
            )}
          </div>
          {actions?.correct && (
            <form
              className="mn-inline-edit"
              onSubmit={event => {
                event.preventDefault();
                if (!text.trim()) return;
                void run(async () => {
                  await handlers.onCorrect(actions.correct!, text);
                  setManaging(false);
                });
              }}
            >
              <input value={text} onChange={event => setText(event.target.value)} placeholder="改写这条理解" maxLength={120} />
              <Button type="submit" variant="filled" size="sm" disabled={busy}>更正</Button>
            </form>
          )}
        </div>
      )}
      {error && <p className="mn-error-line" role="alert">{error}</p>}
    </SurfaceCard>
  );
}

export function ThreadCardsSection({
  threads,
  settings: _settings,
  ...handlers
}: {
  threads: readonly NetworkThread[];
  settings?: import('../api').Settings | undefined;
  onNavigate?: ((href: string) => void) | undefined;
} & ThreadHandlers) {
  const [mode, setMode] = useState<'threads' | 'list'>('threads');
  const visible = threads.filter(thread => thread.status !== 'unknown');

  return (
    <section className="mn-threads" aria-labelledby="mn-threads-title">
      <div className="mn-section-head">
        <h2 id="mn-threads-title">薄弱与掌握脉络</h2>
        <ConnectedGroup
          role="radiogroup"
          size="sm"
          ariaLabel="脉络视图切换"
          value={mode}
          onChange={setMode}
          options={[
            { value: 'threads', label: '按脉络看' },
            { value: 'list', label: '按分类清单' },
          ]}
        />
      </div>
      {mode === 'threads' ? (
        <div className="mn-thread-grid">
          {visible.map(thread => (
            <ThreadCard key={thread.conceptId} thread={thread} handlers={handlers} />
          ))}
          {!visible.length && <p className="mn-empty">还没有形成脉络，先做几道题就会出现证据。</p>}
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
                      <Button
                        variant="text"
                        size="sm"
                        onClick={() => {
                          setMode('threads');
                          requestAnimationFrame(() =>
                            document.getElementById(`mn-node-${thread.conceptId}`)?.scrollIntoView({ behavior: 'smooth' }),
                          );
                        }}
                      >
                        {thread.title}
                      </Button>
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

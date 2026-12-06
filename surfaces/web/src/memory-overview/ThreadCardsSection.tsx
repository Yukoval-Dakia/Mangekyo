import { useState } from 'react';
import { issueGraphQuickPaper } from '../api';
import { Icon } from '../icons';
import { handleInternalLinkClick, navigateHref } from '../shared/safe-navigation';
import { Button, Chip, ConnectedGroup, SurfaceCard, type ChipTone } from '../ui';
import { MemoryActionBar, useMemoryTask, type KeypointHandlers } from './KeypointsPreviewCard';
import type { NetworkThread } from './types';

type ThreadHandlers = Omit<KeypointHandlers, 'heldIds' | 'sourceLinks'>;

const STATUS_LABEL: Record<NetworkThread['status'], string> = { fragile: '需巩固', shaky: '易混淆', steady: '已稳住', unknown: '待摸底' };
const STATUS_TONE: Record<NetworkThread['status'], ChipTone> = { fragile: 'danger', shaky: 'amber', steady: 'sage', unknown: 'neutral' };
const RELATION_LABEL: Record<string, string> = { prereq_of: '先修', targets_concept: '对应', part_of: '属于', contrasts_with: '易混', related_to: '关联' };
const VERDICT_MARK: Record<string, string> = { correct: '✓', incorrect: '×', partial: '◐', unknown: '？' };
const STAGE_LABEL: Record<string, string> = { reading: '审题', modeling: '建模', strategy: '方法选择', execution: '计算与执行', expression: '表达' };

export function memoryReturnHref(href: string) {
  const url = new URL(href, location.origin);
  url.searchParams.set('from', '/me/memory');
  return url.pathname + url.search + url.hash;
}

function ThreadCard({ thread, handlers }: { thread: NetworkThread; handlers: ThreadHandlers }) {
  const [open, setOpen] = useState({ history: false, extras: false, managing: false });
  const [text, setText] = useState('');
  const [quickState, setQuickState] = useState<'idle' | 'busy' | 'error'>('idle');
  const { busy, error, setError, run } = useMemoryTask();
  const primary = thread.misconceptions[0];
  const extras = thread.misconceptions.slice(1);
  const actions = primary ? handlers.hypothesisActions.get(primary.id) : undefined;
  const held = primary?.held ?? false;
  const graphHref = memoryReturnHref(`/materials?tab=graph&focus=${encodeURIComponent(thread.conceptId)}`);

  async function quickPaper() {
    if (quickState === 'busy') return;
    setQuickState('busy');
    try {
      const res = await issueGraphQuickPaper(thread.conceptId);
      if (res.kind === 'paper') {
        navigateHref(res.href ?? `/papers/${encodeURIComponent(res.paperId)}`, handlers.onNavigate);
        setQuickState('idle');
      } else {
        setQuickState('error');
      }
    } catch {
      setQuickState('error');
    }
  }

  return (
    <SurfaceCard as="article" className={`mn-thread is-${thread.status}`} id={`mn-node-${thread.conceptId}`}>
      <header className="mn-thread-head">
        <h3>
          <a href={graphHref} onClick={e => { if (handlers.onNavigate) handleInternalLinkClick(e, graphHref, handlers.onNavigate, false); }}>
            {thread.title}
          </a>
        </h3>
        <Chip tone={STATUS_TONE[thread.status]}>{STATUS_LABEL[thread.status]}</Chip>
      </header>
      <p className="mn-thread-status">{thread.statusText}</p>

      {thread.attempts.length ? (
        <ol className="mn-timeline">
          {thread.attempts.map(attempt => {
            const href = attempt.href ? memoryReturnHref(attempt.href) : undefined;
            return (
              <li key={attempt.ordinal} className={`mn-attempt is-${attempt.verdict}`}>
                <span>第{attempt.ordinal}次</span>
                <span aria-hidden="true">{VERDICT_MARK[attempt.verdict]}</span>
                {href && <a href={href} onClick={e => { if (handlers.onNavigate) handleInternalLinkClick(e, href, handlers.onNavigate, false); }}>看原题</a>}
                {attempt.occurredAt && <time dateTime={attempt.occurredAt}>{attempt.occurredAt.slice(0, 10)}</time>}
                {attempt.errorStage && STAGE_LABEL[attempt.errorStage] && <span className="mn-tag">{STAGE_LABEL[attempt.errorStage]}</span>}
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="mn-muted">还没有独立作答记录。</p>
      )}

      {primary && (
        <div className="mn-misconception-wrap">
          <p className="mn-misconception"><span className="mn-tag">错因</span><span>{primary.summary}</span></p>
          {extras.length > 0 && (
            <>
              <button type="button" className="mn-collapse-toggle" aria-expanded={open.extras} onClick={() => setOpen(s => ({ ...s, extras: !s.extras }))}>
                <span>{open.extras ? '收起其余错因' : `+ 另有 ${extras.length} 条错因`}</span>
              </button>
              {open.extras && <ul className="mn-extra-misconceptions">{extras.map(item => <li key={item.id}>{item.summary}</li>)}</ul>}
            </>
          )}
        </div>
      )}

      {thread.neighbors.length > 0 && (
        <div className="mn-neighbors">
          {thread.neighbors.map(n => {
            const href = n.href ? memoryReturnHref(n.href) : `#mn-node-${n.id}`;
            return (
              <a
                key={`${n.id}:${n.relation}`} className="mn-neighbor-chip" href={href}
                onClick={e => { if (!href.startsWith('#') && handlers.onNavigate) handleInternalLinkClick(e, href, handlers.onNavigate, false); }}
              >{RELATION_LABEL[n.relation] ?? '关联'}·{n.title}</a>
            );
          })}
        </div>
      )}

      {!!thread.studyMarks?.length && (
        <div className="mn-neighbors" aria-label="关联标词">
          {thread.studyMarks.map(({ text: markText, href }, i) => {
            const target = memoryReturnHref(href);
            return (
              <a key={i} className="mn-neighbor-chip" href={target} onClick={e => { if (handlers.onNavigate) handleInternalLinkClick(e, target, handlers.onNavigate, false); }}>
                {markText}
              </a>
            );
          })}
        </div>
      )}

      {!!thread.history?.length && (
        <div className="mn-history">
          <button type="button" className="mn-collapse-toggle" aria-expanded={open.history} onClick={() => setOpen(s => ({ ...s, history: !s.history }))}>
            <span>演变记录（{thread.history.length}）</span>
            <span className={`mn-chevron ${open.history ? 'is-open' : ''}`}><Icon name="chevron" /></span>
          </button>
          <div className="m3e-collapse" data-open={open.history} inert={!open.history}>
            <div className="m3e-collapse-inner"><ul>{thread.history.map((line, i) => <li key={i}>{line}</li>)}</ul></div>
          </div>
        </div>
      )}

      <footer className="mn-thread-actions">
        <Button variant="tonal" size="sm" loading={quickState === 'busy'} onClick={() => void quickPaper()}>去练 1 题</Button>
        <Button variant="text" size="sm" href={thread.companionHref ?? '/companion?review=1'} onNavigate={handlers.onNavigate}>问同伴</Button>
        {quickState === 'error' && <span className="mn-muted">暂时没有可抽的题。</span>}
        {primary && actions && (
          <Button
            variant="text" size="sm" aria-expanded={open.managing}
            onClick={() => {
              if (!open.managing) {
                setText(primary.summary);
                setError('');
              }
              setOpen(s => ({ ...s, managing: !s.managing }));
            }}
          >管理这条记忆</Button>
        )}
      </footer>

      {open.managing && primary && (
        <div className="mn-manage">
          <div className="mn-manage-row">
            <MemoryActionBar
              id={primary.id} held={held} busy={busy} actions={actions} showMastered masteredVariant="tonal"
              onRun={task => void run(task)} onToggleHold={handlers.onToggleHold}
              onMasteredMute={handlers.onMasteredMute ? async id => {
                await handlers.onMasteredMute!(id);
                setOpen(s => ({ ...s, managing: false }));
              } : undefined}
              onToggleSticky={handlers.onToggleSticky} onForget={handlers.onForget}
            />
          </div>
          {actions?.correct && (
            <form
              className="mn-inline-edit"
              onSubmit={e => {
                e.preventDefault();
                if (!text.trim()) return;
                void run(async () => {
                  await handlers.onCorrect(actions.correct!, text);
                  setOpen(s => ({ ...s, managing: false }));
                });
              }}
            >
              <input value={text} onChange={e => setText(e.target.value)} placeholder="改写这条理解" maxLength={120} />
              <Button type="submit" variant="filled" size="sm" disabled={busy}>更正</Button>
            </form>
          )}
        </div>
      )}
      {error && <p className="mn-error-line" role="alert">{error}</p>}
    </SurfaceCard>
  );
}

export function ThreadCardsSection({ threads, settings: _settings, ...handlers }: {
  threads: readonly NetworkThread[];
  settings?: import('../api').Settings | undefined;
  onNavigate?: ((href: string) => void) | undefined;
} & ThreadHandlers) {
  const [mode, setMode] = useState<'threads' | 'list'>('threads');
  const visible = threads.filter(t => t.status !== 'unknown');

  return (
    <section className="mn-threads" aria-labelledby="mn-threads-title">
      <div className="mn-section-head">
        <h2 id="mn-threads-title">薄弱与掌握脉络</h2>
        <ConnectedGroup
          role="radiogroup" size="sm" ariaLabel="脉络视图切换" value={mode} onChange={setMode}
          options={[{ value: 'threads', label: '按脉络看' }, { value: 'list', label: '按分类清单' }]}
        />
      </div>
      {mode === 'threads' ? (
        <div className="mn-thread-grid">
          {visible.map(thread => <ThreadCard key={thread.conceptId} thread={thread} handlers={handlers} />)}
          {!visible.length && <p className="mn-empty">还没有形成脉络，先做几道题就会出现证据。</p>}
        </div>
      ) : (
        <ul className="mn-flat-list">
          {(['fragile', 'shaky', 'steady'] as const).map(status => {
            const group = visible.filter(t => t.status === status);
            if (!group.length) return null;
            return (
              <li key={status}>
                <h3>{STATUS_LABEL[status]}</h3>
                <ul>
                  {group.map(thread => (
                    <li key={thread.conceptId}>
                      <Button variant="text" size="sm" onClick={() => {
                        setMode('threads');
                        requestAnimationFrame(() => document.getElementById(`mn-node-${thread.conceptId}`)?.scrollIntoView({ behavior: 'smooth' }));
                      }}>{thread.title}</Button>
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

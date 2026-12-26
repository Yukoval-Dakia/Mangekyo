import { Fragment, useContext, useState } from 'react';
import { issueGraphQuickPaper } from '../api';
import { Icon } from '../icons';
import { CRAMMING_RISK_LABEL, errorStageLabel, INTERFERENCE_LABEL } from '../learning-labels.ts';
import { handleInternalLinkClick, navigateHref } from '../shared/safe-navigation';
import { isUlid } from '../shared/safe-values';
import { CarePauseContext } from '../shell/care-pause';
import { Button, Chip, ConnectedGroup, runOptimisticUndoAction, SurfaceCard, type ChipTone } from '../ui';
import { MemoryActionBar, useMemoryTask, type KeypointHandlers } from './KeypointsPreviewCard';
import { postMemoryHold, submitCognitiveRebuttal, undoCognitiveRebuttal } from './memory-overview-data';
import type {
  ConceptBeliefProfile, ConceptBeliefState, ExamDecayNodeView, ExamDecayView,
  FireFreshnessEdgeView, NetworkThread, RebuttalKind, WeaknessSummaryView,
} from './types';

type ThreadHandlers = Omit<KeypointHandlers, 'heldIds' | 'sourceLinks'> & {
  onChanged?: (() => void) | undefined;
  heldIds?: ReadonlySet<string>;
  onRebuttal?: typeof submitCognitiveRebuttal;
};

const STATUS_LABEL: Record<NetworkThread['status'], string> = { fragile: '需巩固', shaky: '易混淆', steady: '已稳住', unknown: '待摸底' };
const STATUS_TONE: Record<NetworkThread['status'], ChipTone> = { fragile: 'danger', shaky: 'amber', steady: 'sage', unknown: 'neutral' };
const BELIEF_META: Record<ConceptBeliefState, { label: string; tone: ChipTone }> = {
  observed: { label: '实测', tone: 'sage' },
  prior_belief: { label: '由相关题推估', tone: 'amber' },
  unknown: { label: '尚待实测', tone: 'neutral' },
};
const RELATION_LABEL: Record<string, string> = {
  prereq_of: '先修', targets_concept: '对应', part_of: '属于', contrasts_with: '易混', related_to: '关联',
};
const VERDICT_MARK: Record<string, string> = { correct: '✓', incorrect: '×', partial: '◐', unknown: '？' };
const REBUTTAL_ITEMS: readonly { kind: RebuttalKind; label: string; variant: 'tonal' | 'text' }[] = [
  { kind: 'already_mastered', label: '我其实会了', variant: 'tonal' },
  { kind: 'guessed_downgrade', label: '这题我是蒙的，请下调', variant: 'tonal' },
  { kind: 'careless_slip', label: '只是粗心手滑', variant: 'text' },
];

export function hasThreadEvidence(thread: NetworkThread) {
  return thread.status !== 'unknown' || thread.attempts.length > 0 || Boolean(thread.recoveryRhythm);
}

export function memoryReturnHref(href: string) {
  const origin = typeof location !== 'undefined' ? location.origin : 'http://localhost';
  const url = new URL(href, origin);
  url.searchParams.set('from', '/me/memory');
  return url.pathname + url.search + url.hash;
}

function CollapseToggle({ open, label, chevron, onClick }: { open: boolean; label: string; chevron?: boolean; onClick: () => void }) {
  return (
    <button type="button" className="mn-collapse-toggle" aria-expanded={open} onClick={onClick}>
      <span>{label}</span>
      {chevron && <span className={`mn-chevron ${open ? 'is-open' : ''}`}><Icon name="chevron" /></span>}
    </button>
  );
}

function attemptLabel(attempt: NetworkThread['attempts'][number]) {
  const ms = Date.parse(attempt.occurredAt ?? '');
  const when = Number.isFinite(ms) ? new Date(ms).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }) : '日期未知';
  return attempt.itemId ? `${when} · 题位 ${attempt.itemId}` : when;
}

function ThreadCard({
  thread, profile, decayNode, examDay, fireBadge, weakness, suppressFitQualifier, showRecoveryRhythm, handlers,
}: {
  thread: NetworkThread; profile?: ConceptBeliefProfile | undefined; decayNode?: ExamDecayNodeView | undefined;
  fireBadge?: string | null | undefined; examDay?: string | undefined;
  weakness?: WeaknessSummaryView['priorityConcepts'][number] | undefined;
  suppressFitQualifier: boolean;
  showRecoveryRhythm: boolean;
  handlers: ThreadHandlers;
}) {
  const [open, setOpen] = useState({ history: false, extras: false, managing: false, evidence: false });
  const [text, setText] = useState('');
  const [quickState, setQuickState] = useState<'idle' | 'busy' | 'error'>('idle');
  const { busy, error, setError, run } = useMemoryTask();
  const primary = thread.misconceptions[0];
  const extras = thread.misconceptions.slice(1);
  const actions = isUlid(primary?.id) ? handlers.hypothesisActions.get(primary.id) : undefined;
  const holdTargetId = thread.holdTargetId ?? (isUlid(primary?.id) ? primary.id : thread.conceptId);
  const held = thread.held ?? primary?.held ?? handlers.heldIds?.has(holdTargetId) ?? false;
  const graphHref = memoryReturnHref(`/materials?tab=graph&focus=${encodeURIComponent(thread.conceptId)}`);
  const beliefState: ConceptBeliefState = profile?.beliefState ?? (thread.attempts.length > 0 ? 'observed' : 'unknown');
  const beliefMeta = BELIEF_META[beliefState];
  const crammingRisk = profile?.beliefState === 'observed' && profile.crammingRisk === true;
  const interference = profile?.beliefState === 'observed' && !decayNode?.suppressedByCalmShield
    ? profile.interferenceKind : undefined;
  const stabilityDays = profile?.stabilityDays ?? null;
  const effectiveFire = fireBadge ?? profile?.fireBadge ?? null;
  const evidenceItems = [
    ...thread.attempts.flatMap(a =>
      a.href ? [{ key: a.href, label: '近期作答', href: a.href, date: attemptLabel(a) }] : [],
    ),
    ...[...(profile?.evidenceRefs ?? []), ...(weakness?.evidenceRefs ?? [])].flatMap(r => {
      if (!r.href) return [];
      const label = 'itemId' in r && r.itemId ? '待订正原题' : '支撑证据原卷';
      return [{ key: r.href, label, href: r.href, date: '' }];
    }),
  ].filter((item, idx, list) => list.findIndex(other => other.href === item.href) === idx);
  const linkClick = (href: string) => (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (!href.startsWith('#') && handlers.onNavigate) handleInternalLinkClick(e, href, handlers.onNavigate, false);
  };
  const toggleOpen = (key: keyof typeof open) => setOpen(s => ({ ...s, [key]: !s[key] }));

  async function quickPaper() {
    if (quickState === 'busy') return;
    setQuickState('busy');
    try {
      const res = await issueGraphQuickPaper(thread.conceptId);
      if (res.kind === 'paper') {
        navigateHref(res.href ?? `/papers/${encodeURIComponent(res.paperId)}`, handlers.onNavigate);
        setQuickState('idle');
      } else setQuickState('error');
    } catch {
      setQuickState('error');
    }
  }

  function handleRebuttal(kind: RebuttalKind) {
    void run(async () => {
      const submit = handlers.onRebuttal ?? submitCognitiveRebuttal;
      const submitted = await runOptimisticUndoAction({
        pendingMessage: '正在保存纠偏…',
        successMessage: result => result.message,
        execute: () => submit({
          kind, conceptId: thread.conceptId, title: thread.title, holdTargetId, held,
        }),
        onUndo: async (_token, { undo }) => {
          if ('held' in undo) await postMemoryHold(undo.id, undo.held);
          else await undoCognitiveRebuttal(undo);
          handlers.onChanged?.();
        },
      });
      if (submitted.ok) handlers.onChanged?.();
    });
  }

  if (held && holdTargetId === thread.conceptId) return (
    <SurfaceCard as="article" className="mn-thread" id={`mn-node-${thread.conceptId}`}>
      <h3>{thread.title}</h3>
      <p>{thread.statusText}</p>
      <Button variant="text" size="sm" disabled={busy || !isUlid(holdTargetId)} aria-pressed
        onClick={() => handleRebuttal('exclude_for_now')}>恢复计入</Button>
      {error && <p className="mn-error-line" role="alert">{error}</p>}
    </SurfaceCard>
  );

  const rawProj = decayNode?.projectedRetrievability ?? profile?.examProjectedRetrievability ?? null;
  const visible = examDay && !decayNode?.suppressedByCalmShield && !decayNode?.suppressedByStrategicBlank;
  const projPct = rawProj != null && visible ? Math.round(rawProj * 100) : null;
  const crossing = decayNode ? decayNode.willCrossBeforeTarget : profile?.examWillCrossBeforeTarget;
  const willCross = crossing === true && visible;
  const forecast = projPct === null && visible && (profile || decayNode)
    ? crossing == null ? '考试日保持率未知' : crossing ? '截至考试日结束预计降至 60% 或以下' : '截至考试日结束预计高于 60%'
    : null;
  const qualifyEstimate = profile?.fitStatus === 'prior_locked' && !suppressFitQualifier && !decayNode?.suppressedByCalmShield;
  const firstQualifier = qualifyEstimate ? '（按通用水平估的，做够 8 题后会按你的情况修正）' : '';
  const forecastQualifier = stabilityDays === null ? firstQualifier : qualifyEstimate ? '（按通用水平估的）' : '';

  return (
    <SurfaceCard as="article" className={`mn-thread is-${thread.status}`} id={`mn-node-${thread.conceptId}`}>
      <header className="mn-thread-head">
        <h3><a href={graphHref} onClick={linkClick(graphHref)}>{thread.title}</a></h3>
        <div className="mn-badges">
          <Chip tone={beliefMeta.tone}>{beliefMeta.label}</Chip>
          {thread.status !== 'unknown' && <Chip tone={STATUS_TONE[thread.status]}>{STATUS_LABEL[thread.status]}</Chip>}
        </div>
      </header>
      <p className="mn-thread-status">
        {beliefState === 'prior_belief' ? '这是根据相关题目和基础知识估计的。你还没独立做过这道题，可以随时更正。' : weakness?.reason || thread.statusText}
      </p>

      {(stabilityDays !== null || projPct !== null || effectiveFire || forecast || crammingRisk || interference) && (
        <div className="mn-meta-strip">
          {stabilityDays !== null && (
            <span className="mn-tag">记忆稳态约 {Math.round(stabilityDays)} 天{firstQualifier}</span>
          )}
          {projPct !== null && (
            <span className={`mn-tag${willCross ? ' is-warn' : ''}`}>
              {examDay} 考试日结束预计保持 {projPct}%
              {forecastQualifier}
            </span>
          )}
          {forecast && (
            <span className={`mn-tag${willCross ? ' is-warn' : ''}`}>
              {examDay} · {forecast}{crossing != null && forecastQualifier}
            </span>
          )}
          {effectiveFire && <span className="mn-tag">{effectiveFire}</span>}
          {crammingRisk && <span className="mn-tag" data-cramming-risk="true">{CRAMMING_RISK_LABEL}</span>}
          {interference && <span className="mn-tag" data-interference-kind={interference}>{INTERFERENCE_LABEL[interference]}</span>}
        </div>
      )}

      {!thread.attempts.length && <p className="mn-muted">还没有独立作答记录。</p>}

      {evidenceItems.length > 0 && (
        <div>
          <CollapseToggle open={open.evidence} label={`近期支撑证据（${evidenceItems.length} 条）`}
            chevron onClick={() => toggleOpen('evidence')} />
          {open.evidence && (
            <ul className="mn-extra-misconceptions">
              {evidenceItems.map(item => {
                const target = memoryReturnHref(item.href);
                return (
                  <li key={item.key}>
                    <a href={target} onClick={linkClick(target)}>{item.label}{item.date ? ` · ${item.date}` : ''}</a>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {primary && (
        <div className="mn-misconception-wrap">
          <p className="mn-misconception"><span className="mn-tag">错因</span><span>{primary.summary}</span></p>
          {extras.length > 0 && (
            <>
              <CollapseToggle
                open={open.extras} label={open.extras ? '收起其余错因' : `+ 另有 ${extras.length} 条错因`}
                onClick={() => toggleOpen('extras')}
              />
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
              <a key={`${n.id}:${n.relation}`} className="mn-neighbor-chip" href={href} onClick={linkClick(href)}>
                {RELATION_LABEL[n.relation] ?? '关联'}·{n.title}
              </a>
            );
          })}
        </div>
      )}

      {!!thread.studyMarks?.length && (
        <div className="mn-neighbors" aria-label="关联标词">
          {thread.studyMarks.map(({ text: markText, href }, i) => {
            const target = memoryReturnHref(href);
            return <a key={i} className="mn-neighbor-chip" href={target} onClick={linkClick(target)}>{markText}</a>;
          })}
        </div>
      )}

      {(thread.attempts.length > 0 || !!thread.history?.length) && (
        <div className="mn-history">
          <CollapseToggle open={open.history} chevron onClick={() => toggleOpen('history')}
            label={thread.attempts.length ? `演变记录 · 近期 ${thread.attempts.length} 次作答` : '演变记录'} />
          <div className="m3e-collapse" data-open={open.history} inert={!open.history}>
            <div className="m3e-collapse-inner">
              {thread.attempts.length > 0 && (
                <ol className="mn-timeline">
                  {thread.attempts.map(a => {
                    const href = a.href ? memoryReturnHref(a.href) : undefined;
                    const stage = errorStageLabel(a.errorStage);
                    const rhythm = showRecoveryRhythm ? thread.recoveryRhythm : undefined;
                    return (
                      <Fragment key={a.href ?? a.ordinal}>
                        {rhythm?.recoveredOrdinal === a.ordinal && open.history && (
                          <li className="mn-recovery-rhythm">{rhythm.text}</li>
                        )}
                        <li className={`mn-attempt is-${a.verdict}`}>
                          <time dateTime={a.occurredAt ?? undefined}>{attemptLabel(a)}</time>
                          <span aria-hidden="true">{VERDICT_MARK[a.verdict]}</span>
                          {href && <a href={href} onClick={linkClick(href)}>看原题</a>}
                          {stage && <span className="mn-tag">{stage}</span>}
                        </li>
                      </Fragment>
                    );
                  })}
                </ol>
              )}
              {!!thread.history?.length && <ul>{thread.history.map((line, i) => <li key={i}>{line}</li>)}</ul>}
            </div>
          </div>
        </div>
      )}

      <div className="mn-rebut-bar" role="group" aria-label={`更正判断：${thread.title}`}>
        {REBUTTAL_ITEMS.map(item => (
          <Button key={item.kind} variant={item.variant} size="sm" disabled={busy} onClick={() => handleRebuttal(item.kind)}>
            {item.label}
          </Button>
        ))}
        <Button
          variant="text" size="sm" disabled={busy || !isUlid(holdTargetId)} aria-pressed={held}
          onClick={() => handleRebuttal('exclude_for_now')}
        >
          {held ? '恢复计入' : '先别算这块'}
        </Button>
      </div>

      <footer className="mn-thread-actions">
        <Button variant="tonal" size="sm" loading={quickState === 'busy'} onClick={() => void quickPaper()}>去练 1 题</Button>
        <Button variant="text" size="sm" href={thread.companionHref ?? '/companion?review=1'} onNavigate={handlers.onNavigate}>问同伴</Button>
        {quickState === 'error' && <span className="mn-muted">暂时没有可抽的题。</span>}
        {primary && actions && (
          <Button variant="text" size="sm" aria-expanded={open.managing} onClick={() => {
            if (!open.managing) {
              setText(primary.summary);
              setError('');
            }
            toggleOpen('managing');
          }}>管理这条记忆</Button>
        )}
      </footer>

      {open.managing && primary && (
        <div className="mn-manage">
          <div className="mn-manage-row">
            <MemoryActionBar
              id={primary.id} held={primary.held} busy={busy} actions={actions} showMastered masteredVariant="tonal"
              onRun={task => void run(task)} onToggleHold={handlers.onToggleHold}
              onMasteredMute={handlers.onMasteredMute ? async id => {
                await handlers.onMasteredMute!(id);
                setOpen(s => ({ ...s, managing: false }));
              } : undefined}
              onToggleSticky={handlers.onToggleSticky} onForget={handlers.onForget}
            />
          </div>
          {actions?.correct && (
            <form className="mn-inline-edit" onSubmit={e => {
              e.preventDefault();
              if (!text.trim()) return;
              void run(async () => {
                await handlers.onCorrect(actions.correct!, text);
                setOpen(s => ({ ...s, managing: false }));
              });
            }}>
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

export function ThreadCardsSection({
  threads, conceptProfiles, examDecay, fireEdges, weaknessSummary, carePaused, calmShieldActive, settings: _settings, ...handlers
}: {
  threads: readonly NetworkThread[]; conceptProfiles?: readonly ConceptBeliefProfile[] | undefined;
  examDecay?: ExamDecayView | undefined; fireEdges?: readonly FireFreshnessEdgeView[] | undefined;
  weaknessSummary?: WeaknessSummaryView | undefined; settings?: import('../api').Settings | undefined;
  carePaused?: boolean | undefined; calmShieldActive?: boolean | undefined;
  onNavigate?: ((href: string) => void) | undefined;
} & ThreadHandlers) {
  const [mode, setMode] = useState<'threads' | 'list'>('threads');
  const { active: liveCarePause } = useContext(CarePauseContext);
  const suppressFitQualifier = Boolean(carePaused || calmShieldActive || examDecay?.calmShieldActive);
  const profileById = new Map((conceptProfiles ?? []).map(p => [p.conceptId, p]));
  const decayById = new Map((examDecay?.nodes ?? []).map(n => [n.id, n]));
  const fireByPrereq = new Set((fireEdges ?? []).map(edge => edge.prereqConceptId));
  const weakById = new Map((weaknessSummary?.priorityConcepts ?? []).map(c => [c.conceptId, c]));
  const observedThreads = threads.filter(t => hasThreadEvidence(t) || t.held);
  const knownIds = new Set(observedThreads.map(t => t.conceptId));
  const additionalThreads: NetworkThread[] = (conceptProfiles ?? [])
    .filter(p => !knownIds.has(p.conceptId) && (p.beliefState === 'prior_belief' || p.fireBadge || fireByPrereq.has(p.conceptId)))
    .map(p => ({
      conceptId: p.conceptId, title: p.title, status: 'unknown',
      statusText: p.beliefState === 'prior_belief'
        ? '由关联题与先修关系推估，尚未经本题独立实测。' : '已有高阶题的独立作答线索。',
      attempts: [], misconceptions: [], neighbors: [], evidenceHrefs: [],
    }));
  const visible = [...observedThreads, ...additionalThreads];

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
          {visible.map(thread => (
            <ThreadCard
              key={thread.conceptId} thread={thread} profile={profileById.get(thread.conceptId)}
              decayNode={decayById.get(thread.conceptId)}
              fireBadge={fireByPrereq.has(thread.conceptId) ? '独立练习关联了这个基础点' : null}
              suppressFitQualifier={suppressFitQualifier}
              showRecoveryRhythm={!suppressFitQualifier && !liveCarePause}
              examDay={examDecay?.source === 'exam' && !suppressFitQualifier ? examDecay.targetDay : undefined}
              weakness={suppressFitQualifier || liveCarePause ? undefined : weakById.get(thread.conceptId)}
              handlers={handlers}
            />
          ))}
          {!visible.length && <p className="mn-empty">还没有形成脉络，先做几道题就会出现证据。</p>}
        </div>
      ) : (
        <ul className="mn-flat-list">
          {(['fragile', 'shaky', 'steady', 'unknown'] as const).map(status => {
            const group = visible.filter(t => t.status === status);
            if (!group.length) return null;
            return (
              <li key={status}>
                <h3>{status === 'unknown' ? '关联线索' : STATUS_LABEL[status]}</h3>
                <ul>
                  {group.map(thread => (
                    <li key={thread.conceptId}>
                      <Button variant="text" size="sm" onClick={() => {
                        setMode('threads');
                        requestAnimationFrame(() =>
                          document.getElementById(`mn-node-${thread.conceptId}`)?.scrollIntoView({ behavior: 'smooth' }),
                        );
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

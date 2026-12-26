import { useCallback, useContext, useEffect, useMemo, useState, type MouseEvent } from 'react';
import { formatLearnerError, requestId } from '../api';
import { subscribeDeletionWatermark, synchronizeDeletion } from '../deletion-watermark';
import { pendingErasures, readErasure } from '../erasure';
import { Icon } from '../icons';
import { errorStageLabel } from '../learning-labels.ts';
import { CalmGardeningPanel, type GardeningStatus } from '../materials-v2/CalmGardeningPanel';
import { MathLabel } from '../math-text';
import { CarePauseContext } from '../shell/care-pause';
import { handleInternalLinkClick } from '../shared/safe-navigation';
import { Banner, Button, Chip, ConnectedGroup, LoadingIndicator, SideSheet, SurfaceCard, runOptimisticUndoAction } from '../ui';
import { GoalsPrefsSection } from './GoalsPrefsSection';
import { KeypointsPreviewCard } from './KeypointsPreviewCard';
import {
  memoryOverviewDefaults, memoryOverviewPath, postGardeningUndo, postMasteredMute, postMemoryHold, runActionSpec,
  summarizeCalibrationScorecard,
} from './memory-overview-data';
import { hasThreadEvidence, memoryReturnHref, ThreadCardsSection } from './ThreadCardsSection';
import { ThresholdAnthologySection, WitnessExcerpt } from './ThresholdAnthologySection';
import type {
  CalibrationSummary, GardeningHealth, GardeningRecentItem, MemoryActionSpec, MemoryNetworkView,
  MemoryOverviewPanelProps, MemoryOverviewResponse, MemoryOverviewState, QuietMasteryMirrorView,
  RetentionComparisonReport,
} from './types';

const MEMORY_CHANGE_KEY = 'mangekyo:memory-change';
const PLAYBOOK_STATUS = {
  verified: { tone: 'sage' as const, label: '已实证有效' },
  anti_pattern: { tone: 'danger' as const, label: '反面教训' },
};

function removeMemoryFromState(prev: MemoryOverviewState, id: string): MemoryOverviewState {
  if (prev.status !== 'ready' || !prev.data.memoryNetwork) return prev;
  const net = prev.data.memoryNetwork;
  return {
    status: 'ready',
    data: {
      ...prev.data,
      memoryNetwork: {
        ...net,
        directives: { ...net.directives, items: net.directives.items.filter(item => item.id !== id) },
        heldIds: net.heldIds.filter(heldId => heldId !== id),
      },
    },
  };
}

export function GardeningHealthBar({ health, onOpenLog, onChanged, refreshKey }: {
  health: GardeningHealth | undefined; onOpenLog: () => void; onChanged: () => void; refreshKey: number;
}) {
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [status, setStatus] = useState<GardeningStatus>('loading');
  if (!health) return null;
  const usage = health.utilization;
  const count = typeof status === 'number' ? status : 0;
  const summary = status === 'loading' ? '正在读取整理建议…'
    : status === 'failed' ? '整理建议数量暂时无法核对'
    : count > 0 ? `有 ${count} 处整理建议等你确认 · ${health.hotCount} 条常用要点`
    : health.weeklyCount > 0 ? `本周已自动整理 ${health.weeklyCount} 处 · ${health.hotCount} 条常用要点`
    : `暂无待确认建议 · ${health.hotCount} 条常用要点`;
  return (
    <div className="mn-health-wrap" hidden={status === 'silent'}>
      <div className={`mn-health-bar${count > 0 ? ' is-attention' : ''}`} role="status">
        <span className="mn-health-summary">{summary}</span>
        <span className="mn-health-actions">
          <Button variant="text" size="sm" aria-expanded={showSuggestions} onClick={() => setShowSuggestions(v => !v)}>
            {showSuggestions ? '收起整理建议' : count > 0 ? `查看 ${count} 处整理建议` : '知识库整理建议'}
          </Button>
          {health.recent.length > 0 && <Button variant="text" size="sm" onClick={onOpenLog}>查看整理记录 ›</Button>}
        </span>
      </div>
      {usage && usage.exposed > 0 && (
        <p>记忆带入 {usage.exposed} 次，其中原文引用 {usage.cited} 次。
          {usage.correct + usage.incorrect > 0 && (
            <>
              引用后关联的独立练习答对 {usage.correct} 次，答错 {usage.incorrect} 次。
              每条引用分别统计。
            </>
          )}
        </p>
      )}
      <CalmGardeningPanel open={showSuggestions} onStatus={setStatus} refreshKey={refreshKey} onChanged={onChanged} />
    </div>
  );
}

function UnknownsSection({ unknowns }: { unknowns: MemoryNetworkView['unknowns'] }) {
  const [open, setOpen] = useState(false);
  return (
    <SurfaceCard as="section" className="mn-unknowns" aria-labelledby="mn-unknowns-title">
      <button type="button" className="mn-collapse-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <span id="mn-unknowns-title">还需要了解的地方（{unknowns.count}）</span>
        <span className={`mn-chevron ${open ? 'is-open' : ''}`}><Icon name="chevron" /></span>
      </button>
      <div className="m3e-collapse" data-open={open} inert={!open}>
        <div className="m3e-collapse-inner">
          {unknowns.items.length ? (
            <ul className="mn-unknown-list">
              {unknowns.items.map(item => (
                <li key={item.conceptId}><strong>{item.title}</strong><span className="mn-muted">{item.reason}</span></li>
              ))}
            </ul>
          ) : <p className="mn-empty">没有待摸底的概念。</p>}
          <p className="mn-muted mn-unknown-note">摸底与抽查只在需要时由你或同伴发起，不会自动推送。</p>
        </div>
      </div>
    </SurfaceCard>
  );
}

function StatusDrawer(p: {
  open: boolean; onClose: () => void; network: MemoryNetworkView; calibration: CalibrationSummary;
  erasures: readonly { id: string; blocked: boolean }[]; gardening: GardeningHealth | undefined;
  undoNotice: { ok: boolean; title: string } | null; onUndoGardening: (item: GardeningRecentItem) => Promise<boolean>;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const totalOmissions = p.network.keypointOmissions.reduce((sum, item) => sum + item.count, 0);
  const calibrationText = p.calibration.status === 'available'
    ? `共 ${p.calibration.totalReconciliations} 次核对，命中 ${p.calibration.confirmed} 次，落空 ${p.calibration.missed} 次。`
    : '还没有可核对的记录。';
  const rows: readonly [string, string][] = [
    ['近期更正', `${p.network.recentActivity.corrections} 条已生效`],
    ['近期遗忘', `${p.network.recentActivity.forgotten} 条已生效`],
    ['覆盖范围', `涉及 ${p.network.graph.nodeCount} 个知识点、${p.network.graph.edgeCount} 条关联`],
    ['未带入', `${totalOmissions} 项按权限、时效或长度自动省略`],
  ];
  const openErasure = (e: MouseEvent<HTMLAnchorElement>, href: string) => {
    if (!p.onNavigate) return;
    handleInternalLinkClick(e, href, p.onNavigate, false);
    p.onClose();
  };
  return (
    <SideSheet open={p.open} onClose={p.onClose} title="记忆与整理记录" mobileMode="bottom-sheet">
      <dl className="mn-status-dl">
        {rows.map(([label, text]) => <div key={label}><dt>{label}</dt><dd>{text}</dd></div>)}
        <div>
          <dt>原件删除</dt>
          <dd>
            {p.erasures.length ? p.erasures.map(({ id, blocked }) => {
              const href = `/materials/saved/${id}`;
              return (
                <div key={id}>
                  <a href={href} onClick={e => openErasure(e, href)}>{blocked ? '在线访问已阻断，清理待确认' : '等待删除确认'}</a>
                </div>
              );
            }) : '当前设备没有待确认的删除请求。'}
          </dd>
        </div>
        <div><dt>判断核对</dt><dd>{calibrationText}</dd></div>
        {p.gardening && p.gardening.recent.length > 0 && (
          <div className="mn-gardening-log">
            <dt>最近自动整理</dt>
            <dd>
              {p.undoNotice && (
                <Banner tone={p.undoNotice.ok ? 'sage' : 'danger'}>
                  {p.undoNotice.ok ? '已撤销这次自动整理。' : '未能确认撤销结果，请刷新后查看。'}
                </Banner>
              )}
              <ul>
                {p.gardening.recent.map(item => (
                  <li key={item.actionId}>
                    <span style={{ minWidth: 0, overflowWrap: 'anywhere', overflowX: 'auto' }}>
                      <MathLabel text={item.title} />{item.undone ? '（已撤销）' : ''}
                    </span>
                    {item.canUndo && <Button variant="text" size="sm" onClick={() => void p.onUndoGardening(item)}>撤销</Button>}
                  </li>
                ))}
              </ul>
              <p className="mn-muted">自动整理可以在 7 天内撤销。因撤销来源授权而移除的记录无法恢复。</p>
            </dd>
          </div>
        )}
      </dl>
    </SideSheet>
  );
}

function CalibrationScorecardCard({
  report, calibration,
}: { report: RetentionComparisonReport | null | undefined; calibration: CalibrationSummary }) {
  const summary = summarizeCalibrationScorecard(report, calibration);
  if (summary.state === 'empty') return null;
  return (
    <SurfaceCard as="section" className="mn-cal-card" aria-labelledby="mn-cal-title">
      <div className="mn-section-head">
        <h2 id="mn-cal-title">AI 预测核对</h2>
      </div>
      {summary.state === 'reconciled_only' && (
        <p className="mn-sub">预测命中 {summary.confirmed} 次，落空 {summary.missed} 次。</p>
      )}
      {summary.state === 'counts' && (
        <p className="mn-sub">共核对 {summary.sampleCount} 次预测，实际答对 {summary.correct} 次。</p>
      )}
      {summary.state === 'ready' && <>
        <p className="mn-sub">
          本次核对了 {summary.sampleCount} 次独立作答。AI 当时预测的平均答对概率为 {summary.meanPredictedPct}%，实际正确率为 {summary.observedRatePct}%。
        </p>
        <details>
          <summary>预测分档与说明<span className="mn-chevron"><Icon name="chevron" /></span></summary>
          <ul className="mn-cal-bars" aria-label="按当时预测的答对概率分档">
            {summary.bars.map(bar => (
              <li key={bar.label} className="mn-cal-row">
                <span className="mn-cal-label">{bar.label}（{bar.count} 次）</span>
                <div className="mn-cal-tracks">
                  {([['pred', '平均预测', bar.predicted], ['obs', '实际正确率', bar.observed]] as const).map(([cls, lbl, rate]) => (
                    <div key={cls} className="mn-cal-track">
                      <span className={`mn-cal-bar-${cls}`} style={{ width: `${rate * 100}%` }} />
                      <span className="mn-cal-val">{lbl} {Math.round(rate * 100)}%</span>
                    </div>
                  ))}
                </div>
              </li>
            ))}
          </ul>
          <p className="mn-muted">每次独立作答权重相同。历史汇总要求有当时的预测概率。成对比较还要求同一次作答有对照预测概率。</p>
          {summary.ecePct !== null && (
            <p className="mn-muted">校准偏差（ECE）为 {summary.ecePct} 个百分点。先算各档平均预测与实际正确率的绝对差，再按各档次数加权平均。</p>
          )}
          {summary.brier !== null && (
            <p className="mn-muted">概率预测误差（Brier）为 {summary.brier}。将每次预测概率与实际结果（对为 1，错为 0）的差平方后取平均。</p>
          )}
        </details>
      </>}
    </SurfaceCard>
  );
}

function QuietMasteryMirrorCard({
  mirror, onNavigate,
}: { mirror: QuietMasteryMirrorView | undefined; onNavigate?: ((href: string) => void) | undefined }) {
  if (mirror?.status !== 'ready') return null;
  const { card } = mirror;
  const sides = [
    ['past', '', `当时卡壳 · ${new Date(card.past.occurredAt).toLocaleDateString('zh-CN')}`,
      card.past.stuckExcerpt, card.past.href, '回看原题'],
    ['now', ' is-now', `独立答对 · ${new Date(card.present.occurredAt).toLocaleDateString('zh-CN')}`,
      card.present.independentStepExcerpt, card.present.href, '查看本次作答'],
  ] as const;
  return (
    <SurfaceCard as="section" className="mn-mirror-card" aria-labelledby="mn-mirror-title">
      <div className="mn-section-head">
        <h2 id="mn-mirror-title">我的进步 · {card.conceptTitle}</h2>
        <span className="mn-muted">
          {card.comparison === 'same_question' ? '同题重做' : card.comparison === 'different_questions' ? '同概念换题' : '同概念对照'}
        </span>
      </div>
      <div className="mn-mirror-pair">
        {sides.map(([key, cls, tag, text, rawHref, cta]) => {
          const href = rawHref ? memoryReturnHref(rawHref) : undefined;
          return (
            <div key={key} className={`mn-mirror-side${cls}`}>
              <span className="mn-tag">{tag}</span>
              <WitnessExcerpt text={text} />
              {href && (
                <a href={href} onClick={e => { if (onNavigate) handleInternalLinkClick(e, href, onNavigate, false); }}>{cta}</a>
              )}
            </div>
          );
        })}
      </div>
    </SurfaceCard>
  );
}

function WeaknessMetacogDigest({ data }: { data: MemoryOverviewResponse }) {
  const { weaknessSummary: weakness, examDecay, memoryNetwork, metacognitivePatterns } = data;
  const quiet = data.carePaused || data.calmShieldActive || examDecay?.calmShieldActive;
  const patterns = quiet ? undefined : metacognitivePatterns;
  const excluded = new Set(memoryNetwork?.heldIds);
  for (const t of memoryNetwork?.threads ?? []) if (t.held || t.misconceptions.some(m => m.held)) excluded.add(t.conceptId);
  for (const node of examDecay?.nodes ?? []) if (node?.suppressedByCalmShield) excluded.add(node.id);
  const habit = patterns?.metacognitiveHabits.find(h => errorStageLabel(h.errorStage) &&
    (!Array.isArray(h.conceptIds) || !h.conceptIds.some(id => excluded.has(id))));
  const alert = habit ? undefined : patterns?.masteryIllusionAlerts.find(a =>
    typeof a.promptExcerpt === 'string' && a.promptExcerpt.trim() && (!a.conceptId || !excluded.has(a.conceptId)));
  const alertLabel = alert && errorStageLabel(alert.errorStage);
  const stageTags = (weakness?.topErrorStages ?? []).flatMap(({ stage, count }) => {
    if (stage === (habit?.errorStage ?? alert?.errorStage)) return [];
    const label = errorStageLabel(stage);
    return label ? [<span key={stage} className="mn-tag">{label} · {count} 次</span>] : [];
  }).slice(0, 3);
  const hasWeak = !quiet && weakness?.status === 'ready';
  if (!hasWeak && !habit && !alert && !examDecay?.calmShieldNotice) return null;
  return (
    <SurfaceCard as="section" className="mn-digest" aria-label="失分环节与元认知线索">
      {examDecay?.calmShieldNotice && <p className="mn-muted">{examDecay.calmShieldNotice}</p>}
      {hasWeak && (
        <div>
          <p className="mn-sub">独立学习记录 · {weakness.sampleCount} 条</p>
          {stageTags.length > 0 && <div className="mn-meta-strip">{stageTags}</div>}
        </div>
      )}
      {habit ? (
        <div className="mn-growth-check">
          <strong>{habit.crossSubject === true ? habit.label : errorStageLabel(habit.errorStage)}</strong>
          {typeof habit.crossSubject === 'boolean' && <p className="mn-sub">{habit.confidenceNote}</p>}
          <p>{habit.preStartHint}</p>
        </div>
      ) : alert && (
        <div className="mn-growth-check">
          <strong>当时有把握但答错了{alertLabel && ` · ${alertLabel}`}</strong>
          <p className="mn-sub"><q>{alert.promptExcerpt}</q></p>
          <p>对照题干，检查当时最有把握的那一步是否满足题目条件。</p>
        </div>
      )}
    </SurfaceCard>
  );
}

export function MemoryOverviewPanel({
  fetchJson = memoryOverviewDefaults.fetchOverview,
  fetchComparisons = memoryOverviewDefaults.fetchComparisons,
  initialOverview, initialComparisons, hideHeading = false, renderHeaderExtra, settings, onNavigate,
}: MemoryOverviewPanelProps) {
  const { active: liveCarePause } = useContext(CarePauseContext);
  const [state, setState] = useState<MemoryOverviewState>(
    initialOverview ? { status: 'ready', data: initialOverview } : { status: 'loading' },
  );
  const [comparisons, setComparisons] = useState<RetentionComparisonReport | null | undefined>(initialComparisons);
  const [reloadKey, setReloadKey] = useState(0);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const wantNewDirective = new URLSearchParams(typeof location !== 'undefined' ? location.search : '').get('new') === 'directive';
  const [activeLane, setActiveLane] = useState<'all' | 'rules' | 'growth' | 'playbooks'>(() => (wantNewDirective ? 'rules' : 'all'));
  const [composeDirectiveSignal, setComposeDirectiveSignal] = useState(() => (wantNewDirective ? 1 : 0));
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [undoNotice, setUndoNotice] = useState<{ ok: boolean; title: string } | null>(null);

  useEffect(() => {
    if (!wantNewDirective) return;
    setActiveLane('rules');
    setComposeDirectiveSignal(n => n + 1);
  }, [wantNewDirective]);
  useEffect(() => {
    if (!undoNotice) return;
    const t = setTimeout(() => setUndoNotice(null), 4000);
    return () => clearTimeout(t);
  }, [undoNotice]);

  const reload = useCallback(() => setReloadKey(k => k + 1), []);
  const changed = useCallback(() => {
    try { localStorage.setItem(MEMORY_CHANGE_KEY, requestId()); } catch { /* ignore storage restrictions */ }
    reload();
  }, [reload]);

  useEffect(() => {
    const sync = (e: StorageEvent) => { if (e.key === MEMORY_CHANGE_KEY) reload(); };
    window.addEventListener('storage', sync);
    const unsubscribe = subscribeDeletionWatermark(reload);
    void synchronizeDeletion().catch(() => {});
    return () => {
      window.removeEventListener('storage', sync);
      unsubscribe();
    };
  }, [reload]);

  useEffect(() => {
    if (initialOverview) return;
    let cancelled = false;
    setState(prev => prev.status === 'ready'
      ? { ...prev, data: { ...prev.data, metacognitivePatterns: undefined, weaknessSummary: undefined } }
      : { status: 'loading' });
    fetchJson(memoryOverviewPath('/memory/overview'))
      .then(data => { if (!cancelled) setState({ status: 'ready', data }); })
      .catch(err => {
        if (cancelled) return;
        const status = (err as Error & { status?: number }).status;
        setState({
          status: 'error', code: status === 404 ? 'not-found' : status === 0 ? 'parse' : 'network',
          message: status === 404 ? '学情与记忆服务尚未就绪。' : '暂时无法读取学情与记忆概览。',
        });
      });
    return () => { cancelled = true; };
  }, [fetchJson, initialOverview, reloadKey, liveCarePause]);

  useEffect(() => {
    if (initialComparisons !== undefined) return;
    let cancelled = false;
    void fetchComparisons()
      .then(data => { if (!cancelled) setComparisons(data); })
      .catch(() => { if (!cancelled) setComparisons(null); });
    return () => { cancelled = true; };
  }, [fetchComparisons, initialComparisons, reloadKey]);

  const network = state.status === 'ready' ? state.data.memoryNetwork : undefined;
  const heldIds = useMemo(() => new Set(network?.heldIds), [network?.heldIds]);

  const runAndRefresh = useCallback(async (work: Promise<unknown>) => {
    await work;
    changed();
  }, [changed]);
  const runSpec = useCallback(
    (spec: MemoryActionSpec, text?: string) =>
      runAndRefresh(runActionSpec({ ...spec, body: { ...spec.body, ...(text ? { text } : {}), requestId: requestId() } })),
    [runAndRefresh],
  );
  const masteredMute = useCallback((id: string) => runAndRefresh(postMasteredMute(id)), [runAndRefresh]);
  const toggleHold = useCallback((id: string, held: boolean) => runAndRefresh(postMemoryHold(id, held)), [runAndRefresh]);

  const forgetWithUndo = useCallback(async (spec: MemoryActionSpec, id: string) => {
    let snapshot: MemoryOverviewState | null = null;
    const outcome = await runOptimisticUndoAction({
      pendingMessage: '正在移出这条记忆…',
      successMessage: receipt => (receipt?.memory?.undo_token ? '这条记忆已移出同伴参考，可撤回（⌘Z）。' : '这条记忆已移出同伴参考。'),
      errorMessage: err => formatLearnerError(err, '暂时无法移出这条记忆，已恢复原状态。'),
      undoLabel: '撤回',
      applyOptimistic: () => setState(prev => ((snapshot = prev), removeMemoryFromState(prev, id))),
      rollback: () => { if (snapshot) setState(snapshot); },
      execute: () => runActionSpec({ ...spec, body: { ...spec.body, requestId: requestId() } }) as Promise<{
        id?: string; memory?: { undo_token?: string };
      } | null>,
      getUndoToken: receipt => receipt?.memory?.undo_token,
      onUndo: async (undoToken, receipt) => {
        if (!undoToken || !receipt?.id) return;
        await runActionSpec({
          method: 'POST', path: `/api/memory/claims/${encodeURIComponent(receipt.id)}/undo`, body: { undo_token: undoToken },
        });
        changed();
      },
    });
    if (outcome.ok) {
      void synchronizeDeletion().catch(() => {});
      changed();
    }
  }, [changed]);

  const undoGardening = useCallback(async (item: GardeningRecentItem): Promise<boolean> => {
    setUndoNotice(null);
    try {
      await postGardeningUndo(item.actionId, item.undoToken);
      setUndoNotice({ ok: true, title: item.title });
      changed();
      return true;
    } catch {
      setUndoNotice({ ok: false, title: item.title });
      return false;
    }
  }, [changed]);

  const hypothesisActions = useMemo(() => new Map((network?.manageActions ?? []).map(item => [item.id, item.actions])), [network]);
  const gardening = state.status === 'ready' && !liveCarePause && !state.data.carePaused &&
    !state.data.calmShieldActive && !state.data.examDecay?.calmShieldActive ? state.data.gardening : undefined;
  const recentCount = network ? network.recentActivity.corrections + network.recentActivity.forgotten : 0;
  const hasActivity = Boolean(network && (recentCount > 0 || gardening?.recent.length));
  const erasures = useMemo(() => pendingErasures().map(id => ({ id, blocked: readErasure(id)?.receipt?.blocked === true })), [reloadKey]);

  const sourceLinks = useMemo(() => {
    const map = new Map<string, { href: string; label: string }>();
    const goalId = network?.directives.goal?.witnessId;
    if (goalId) map.set(goalId, { href: `#mn-node-${goalId}`, label: '当前目标' });
    for (const item of network?.directives.items ?? []) {
      map.set(item.id, { href: `#mn-node-${item.id}`, label: item.kind === 'refusal' ? '明确拒绝' : '学习偏好' });
    }
    const origin = typeof location !== 'undefined' ? location.origin : 'http://localhost';
    for (const thread of network?.threads ?? []) {
      if (!hasThreadEvidence(thread)) continue;
      const node = { href: `#mn-node-${thread.conceptId}`, label: thread.title };
      map.set(thread.conceptId, node);
      for (const item of thread.misconceptions) map.set(item.id, node);
      for (const attempt of thread.attempts) {
        if (!attempt.href) continue;
        const url = new URL(attempt.href, origin);
        const id = url.searchParams.get('attempt');
        if (!id) continue;
        // 仅提交级的证据没有指定题位。逐题链接由脉络的作答明细保留。
        url.searchParams.delete('item');
        map.set(id, { href: memoryReturnHref(url.pathname + url.search), label: '原卷作答' });
      }
    }
    return map;
  }, [network]);

  const sharedHandlers = {
    hypothesisActions, onNavigate, onToggleHold: toggleHold, onMasteredMute: masteredMute,
    onToggleSticky: runSpec, onCorrect: runSpec, onForget: forgetWithUndo,
  };
  const showLane = (lane: 'rules' | 'growth' | 'playbooks') => activeLane === 'all' || activeLane === lane;

  return (
    <section className="memory-network mn" aria-labelledby={hideHeading ? undefined : 'memory-network-title'}>
      {!hideHeading && (
        <header className="mn-head">
          <div>
            <h2 id="memory-network-title">记忆网络</h2>
            <p className="mn-sub">同伴记住了什么、为什么这样判断，以及你可以随时改写或遗忘。</p>
          </div>
          {(hasActivity || erasures.length > 0) && network && (
            <Button variant="tonal" size="sm" onClick={() => setDrawerOpen(true)}>
              {hasActivity ? `近 7 天 ${recentCount} 条更新` : '查看状态记录'}
            </Button>
          )}
        </header>
      )}
      {renderHeaderExtra?.()}
      {state.status === 'loading' && <LoadingIndicator inline label="正在读取学情与记忆…" />}
      {state.status === 'error' && (
        <Banner tone="danger" action={<Button variant="tonal" size="sm" onClick={reload}>重新加载</Button>}>{state.message}</Banner>
      )}

      {state.status === 'ready' && (
        <>
          <CalibrationScorecardCard report={comparisons} calibration={state.data.calibration} />
          <QuietMasteryMirrorCard mirror={state.data.quietMasteryMirror} onNavigate={onNavigate} />
          <ThresholdAnthologySection
            anthology={state.data.thresholdAnthology} playbooks={state.data.lanes?.playbooks} onNavigate={onNavigate} onChanged={changed}
          />
          {Boolean(state.data.shadowSources?.length) && (
            <section aria-label="跟读自评来源">
              <h3>跟读自评</h3>
              <ul>
                {state.data.shadowSources?.map(source => (
                  <li key={source.ref.id}>
                    <a href={source.href}><q>{source.sentence}</q></a> · {source.rating} · {source.recordedAt.slice(0, 10)}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}

      {state.status === 'ready' && network && (
        <>
          <GardeningHealthBar health={gardening} onOpenLog={() => setDrawerOpen(true)} onChanged={changed} refreshKey={reloadKey} />
          <KeypointsPreviewCard
            keypoints={network.keypoints} refreshKey={reloadKey} expanded={previewExpanded} onExpand={() => setPreviewExpanded(v => !v)}
            heldIds={heldIds} sourceLinks={sourceLinks} {...sharedHandlers}
          />
          <div className="mn-lane-tabs">
            <ConnectedGroup
              role="radiogroup" size="sm" ariaLabel="按类型筛选记忆" value={activeLane} onChange={setActiveLane}
              options={[
                { value: 'all', label: '全部记录' },
                { value: 'rules', label: `我的规则（${state.data.lanes?.rules.length ?? network.directives.items.length}）` },
                { value: 'growth', label: `我的成长线（${network.threads.filter(hasThreadEvidence).length}）` },
                { value: 'playbooks', label: `对我有用的讲法（${state.data.lanes?.playbooks.length ?? 0}）` },
              ]}
            />
          </div>
          {showLane('rules') && (
            <GoalsPrefsSection
              directives={network.directives} composeDirectiveSignal={composeDirectiveSignal} onCorrect={runSpec}
              onForget={forgetWithUndo} onChanged={changed} onToggleHold={toggleHold} onNavigate={onNavigate}
            />
          )}
          {showLane('growth') && (
            <>
              {!liveCarePause && <WeaknessMetacogDigest data={state.data} />}
              <ThreadCardsSection
                heldIds={heldIds}
                threads={network.threads} conceptProfiles={state.data.conceptProfiles} examDecay={state.data.examDecay}
                carePaused={state.data.carePaused} calmShieldActive={state.data.calmShieldActive}
                fireEdges={state.data.fireEdges} weaknessSummary={state.data.weaknessSummary} settings={settings}
                onChanged={changed} {...sharedHandlers}
              />
              <UnknownsSection unknowns={network.unknowns} />
            </>
          )}
          {showLane('playbooks') && (
            <section className="mn-playbooks" aria-labelledby="mn-playbooks-title">
              <div className="mn-section-head"><h2 id="mn-playbooks-title">对我有用的讲法</h2></div>
              {state.data.lanes?.playbooks.length ? (
                <div className="mn-playbook-grid">
                  {state.data.lanes.playbooks.map(pb => {
                    const meta = pb.status === 'verified' || pb.status === 'anti_pattern'
                      ? PLAYBOOK_STATUS[pb.status] : { tone: 'neutral' as const, label: '候选讲法' };
                    return (
                      <SurfaceCard key={pb.id} as="article" className={`mn-playbook-card ${pb.held ? 'is-held' : ''}`}>
                        <header className="mn-thread-head">
                          <h3><MathLabel text={pb.steps[0] || '教学讲法'} /></h3>
                          <div className="mn-badges">
                            <Chip tone={meta.tone}>{meta.label}</Chip>
                            <Chip tone="neutral">{pb.provenanceLabel}</Chip>
                          </div>
                        </header>
                        {pb.steps.length > 1 && (
                          <ul className="mn-playbook-steps">
                            {pb.steps.slice(1, 3).map((s, i) => <li key={i}><MathLabel text={s} /></li>)}
                          </ul>
                        )}
                        {pb.counterexamples.length > 0 && (
                          <p className="mn-muted">避坑：{pb.counterexamples.map((s, i) => (
                            <span key={i}>{i > 0 && '；'}<MathLabel text={s} /></span>
                          ))}</p>
                        )}
                        <div className="mn-keypoint-actions">
                          <Button variant="text" size="sm" aria-pressed={pb.held} onClick={() => void toggleHold(pb.id, !pb.held)}>
                            {pb.held ? '恢复带入' : '🚫 暂不带入'}
                          </Button>
                        </div>
                      </SurfaceCard>
                    );
                  })}
                </div>
              ) : <p className="mn-empty">完成更多带复盘的练习后，经实证有效的讲法会自动沉淀到这里。</p>}
            </section>
          )}
          <StatusDrawer
            open={drawerOpen} onClose={() => setDrawerOpen(false)} network={network} calibration={state.data.calibration}
            erasures={erasures} gardening={gardening} undoNotice={undoNotice} onUndoGardening={undoGardening} onNavigate={onNavigate}
          />
        </>
      )}
      {state.status === 'ready' && !network && <p className="mn-muted">学情与记忆视图暂未就绪，稍后可重试。</p>}
    </section>
  );
}

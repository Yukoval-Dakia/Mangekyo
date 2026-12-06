import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatLearnerError, requestId } from '../api';
import { latestKey, synchronizeDeletion } from '../deletion-watermark';
import { pendingErasures, readErasure } from '../erasure';
import { Icon } from '../icons';
import { CalmGardeningPanel } from '../materials-v2/CalmGardeningPanel';
import { handleInternalLinkClick } from '../shared/safe-navigation';
import { Banner, Button, Chip, ConnectedGroup, LoadingIndicator, SideSheet, SurfaceCard, runOptimisticUndoAction } from '../ui';
import { GoalsPrefsSection } from './GoalsPrefsSection';
import { KeypointsPreviewCard } from './KeypointsPreviewCard';
import { memoryOverviewDefaults, postGardeningUndo, postMasteredMute, postMemoryHold, runActionSpec } from './memory-overview-data';
import { memoryReturnHref, ThreadCardsSection } from './ThreadCardsSection';
import type {
  CalibrationSummary,
  GardeningHealth,
  GardeningRecentItem,
  MemoryActionSpec,
  MemoryNetworkView,
  MemoryOverviewPanelProps,
  MemoryOverviewState,
} from './types';

const MEMORY_CHANGE_KEY = 'mangekyo:memory-change';

function GardeningHealthBar({ health, onOpenLog }: { health: GardeningHealth | undefined; onOpenLog: () => void }) {
  const [showSuggestions, setShowSuggestions] = useState(false);
  if (!health) return null;
  const summary =
    health.pendingConflicts > 0
      ? `有 ${health.pendingConflicts} 处整理建议等你确认 · ${health.hotCount} 条常用要点`
      : health.weeklyCount > 0
        ? `知识库已自动整理 ${health.weeklyCount} 处重复与过期记录 · ${health.hotCount} 条常用要点`
        : `知识库状态清爽 · ${health.hotCount} 条常用要点 · 本周无需额外整理`;
  return (
    <div className="mn-health-wrap">
      <div className={`mn-health-bar${health.pendingConflicts > 0 ? ' is-attention' : ''}`} role="status">
        <span className="mn-health-summary">{summary}</span>
        <span className="mn-health-actions">
          <Button variant="text" size="sm" aria-expanded={showSuggestions} onClick={() => setShowSuggestions(v => !v)}>
            {showSuggestions
              ? '收起整理建议'
              : health.pendingConflicts > 0
                ? `查看 ${health.pendingConflicts} 处整理建议`
                : '知识库整理建议'}
          </Button>
          {health.recent.length > 0 && (
            <Button variant="text" size="sm" onClick={onOpenLog}>
              查看整理记录 ›
            </Button>
          )}
        </span>
      </div>
      {showSuggestions && <CalmGardeningPanel />}
    </div>
  );
}

function UnknownsSection({ unknowns }: { unknowns: MemoryNetworkView['unknowns'] }) {
  const [open, setOpen] = useState(false);
  return (
    <SurfaceCard as="section" className="mn-unknowns" aria-labelledby="mn-unknowns-title">
      <button type="button" className="mn-collapse-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <span id="mn-unknowns-title">还缺少证据、暂不武断判断的内容（{unknowns.count}）</span>
        <span className={`mn-chevron ${open ? 'is-open' : ''}`}>
          <Icon name="chevron" />
        </span>
      </button>
      <div className="m3e-collapse" data-open={open} inert={!open}>
        <div className="m3e-collapse-inner">
          {unknowns.items.length ? (
            <ul className="mn-unknown-list">
              {unknowns.items.map(item => (
                <li key={item.conceptId}>
                  <strong>{item.title}</strong>
                  <span className="mn-muted">{item.reason}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mn-empty">没有待摸底的概念。</p>
          )}
          <p className="mn-muted mn-unknown-note">摸底与抽查只在需要时由你或同伴发起，不会自动推送。</p>
        </div>
      </div>
    </SurfaceCard>
  );
}

function StatusDrawer(p: {
  open: boolean;
  onClose: () => void;
  network: MemoryNetworkView;
  calibration: CalibrationSummary;
  erasures: readonly { id: string; blocked: boolean }[];
  gardening: GardeningHealth | undefined;
  undoNotice: { ok: boolean; title: string } | null;
  onUndoGardening: (item: GardeningRecentItem) => Promise<boolean>;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const totalOmissions = p.network.keypointOmissions.reduce((sum, item) => sum + item.count, 0);
  return (
    <SideSheet open={p.open} onClose={p.onClose} title="记忆与整理记录" mobileMode="bottom-sheet">
      <dl className="mn-status-dl">
        <div>
          <dt>近期更正</dt>
          <dd>{p.network.recentActivity.corrections} 条已生效</dd>
        </div>
        <div>
          <dt>近期遗忘</dt>
          <dd>{p.network.recentActivity.forgotten} 条已生效</dd>
        </div>
        <div>
          <dt>覆盖范围</dt>
          <dd>
            涉及 {p.network.graph.nodeCount} 个知识点、{p.network.graph.edgeCount} 条关联
          </dd>
        </div>
        <div>
          <dt>未带入</dt>
          <dd>{totalOmissions} 项按权限、时效或长度自动省略</dd>
        </div>
        <div>
          <dt>原件删除</dt>
          <dd>
            {p.erasures.length
              ? p.erasures.map(({ id, blocked }) => {
                  const href = `/materials/saved/${id}`;
                  return (
                    <div key={id}>
                      <a
                        href={href}
                        onClick={e => {
                          if (!p.onNavigate) return;
                          handleInternalLinkClick(e, href, p.onNavigate, false);
                          p.onClose();
                        }}
                      >
                        {blocked ? '在线访问已阻断，清理待确认' : '等待删除确认'}
                      </a>
                    </div>
                  );
                })
              : '当前设备没有待确认的删除请求。'}
          </dd>
        </div>
        <div>
          <dt>判断核对</dt>
          <dd>
            {p.calibration.status === 'available'
              ? `共 ${p.calibration.totalReconciliations} 次核对，命中 ${p.calibration.confirmed} 次，落空 ${p.calibration.missed} 次。`
              : '还没有可核对的记录。'}
          </dd>
        </div>
        {p.gardening && p.gardening.recent.length > 0 && (
          <div className="mn-gardening-log">
            <dt>最近自动整理</dt>
            <dd>
              {p.undoNotice && (
                <Banner tone={p.undoNotice.ok ? 'sage' : 'danger'}>
                  {p.undoNotice.ok ? `已撤销「${p.undoNotice.title}」。` : `「${p.undoNotice.title}」未能撤销，请刷新后查看。`}
                </Banner>
              )}
              <ul>
                {p.gardening.recent.map(item => (
                  <li key={item.actionId}>
                    <span>
                      {item.title}
                      {item.undone ? '（已撤销）' : ''}
                    </span>
                    {item.canUndo && (
                      <Button variant="text" size="sm" onClick={() => void p.onUndoGardening(item)}>
                        撤销
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
              <p className="mn-muted">每条自动整理 7 天内可撤销；因来源撤权移除的记录无法恢复。</p>
            </dd>
          </div>
        )}
      </dl>
    </SideSheet>
  );
}

export function MemoryOverviewPanel({
  fetchJson = memoryOverviewDefaults.fetchOverview,
  initialOverview,
  hideHeading = false,
  renderHeaderExtra,
  settings,
  onNavigate,
}: MemoryOverviewPanelProps) {
  const [state, setState] = useState<MemoryOverviewState>(
    initialOverview ? { status: 'ready', data: initialOverview } : { status: 'loading' },
  );
  const [reloadKey, setReloadKey] = useState(0);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const wantNewDirective = new URLSearchParams(typeof location !== 'undefined' ? location.search : '').get('new') === 'directive';
  const [activeLane, setActiveLane] = useState<'all' | 'rules' | 'growth' | 'playbooks'>(() => (wantNewDirective ? 'rules' : 'all'));
  const [composeDirectiveSignal, setComposeDirectiveSignal] = useState(() => (wantNewDirective ? 1 : 0));
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [undoNotice, setUndoNotice] = useState<{ ok: boolean; title: string } | null>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!wantNewDirective) return;
    setActiveLane('rules');
    setComposeDirectiveSignal(n => n + 1);
  }, [wantNewDirective]);
  useEffect(
    () => () => {
      if (undoTimer.current) clearTimeout(undoTimer.current);
    },
    [],
  );

  const reload = useCallback(() => setReloadKey(k => k + 1), []);
  const changed = useCallback(() => {
    try {
      localStorage.setItem(MEMORY_CHANGE_KEY, requestId());
    } catch {
      /* ignore storage restrictions */
    }
    reload();
  }, [reload]);

  useEffect(() => {
    const sync = (e: StorageEvent) => {
      if (e.key === MEMORY_CHANGE_KEY || e.key === latestKey) reload();
    };
    window.addEventListener('storage', sync);
    window.addEventListener(latestKey, reload);
    void synchronizeDeletion().catch(() => {});
    return () => {
      window.removeEventListener('storage', sync);
      window.removeEventListener(latestKey, reload);
    };
  }, [reload]);

  useEffect(() => {
    if (initialOverview) return;
    let cancelled = false;
    setState(prev => (prev.status === 'ready' ? prev : { status: 'loading' }));
    fetchJson('/memory/overview')
      .then(data => {
        if (!cancelled) setState({ status: 'ready', data });
      })
      .catch(err => {
        if (cancelled) return;
        const status = (err as Error & { status?: number }).status;
        setState({
          status: 'error',
          code: status === 404 ? 'not-found' : status === 0 ? 'parse' : 'network',
          message: status === 404 ? '学情与记忆服务尚未就绪。' : '暂时无法读取学情与记忆概览。',
        });
      });
    return () => {
      cancelled = true;
    };
  }, [fetchJson, initialOverview, reloadKey]);

  const network = state.status === 'ready' ? state.data.memoryNetwork : undefined;
  const heldIds = useMemo(() => new Set(network?.heldIds), [network?.heldIds]);

  const runSpec = useCallback(
    async (spec: MemoryActionSpec, text?: string) => {
      await runActionSpec({ ...spec, body: { ...spec.body, ...(text ? { text } : {}), requestId: requestId() } });
      changed();
    },
    [changed],
  );
  const masteredMute = useCallback(
    async (id: string) => {
      await postMasteredMute(id);
      changed();
    },
    [changed],
  );
  const toggleHold = useCallback(
    async (id: string, held: boolean) => {
      await postMemoryHold(id, held);
      changed();
    },
    [changed],
  );

  const forgetWithUndo = useCallback(
    async (spec: MemoryActionSpec, id: string) => {
      let snapshot: MemoryOverviewState | null = null;
      const outcome = await runOptimisticUndoAction({
        pendingMessage: '正在移出这条记忆…',
        successMessage: receipt => (receipt?.memory?.undo_token ? '这条记忆已移出同伴参考，可撤回（⌘Z）。' : '这条记忆已移出同伴参考。'),
        errorMessage: err => formatLearnerError(err, '暂时无法移出这条记忆，已恢复原状态。'),
        undoLabel: '撤回',
        applyOptimistic: () => {
          setState(prev => {
            snapshot = prev;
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
          });
        },
        rollback: () => {
          if (snapshot) setState(snapshot);
        },
        execute: () =>
          runActionSpec({ ...spec, body: { ...spec.body, requestId: requestId() } }) as Promise<{
            id?: string;
            memory?: { undo_token?: string };
          } | null>,
        getUndoToken: receipt => receipt?.memory?.undo_token,
        onUndo: async (undoToken, receipt) => {
          if (!undoToken || !receipt?.id) return;
          await runActionSpec({
            method: 'POST',
            path: `/api/memory/claims/${encodeURIComponent(receipt.id)}/undo`,
            body: { undo_token: undoToken },
          });
          changed();
        },
      });
      if (outcome.ok) {
        void synchronizeDeletion().catch(() => {});
        changed();
      }
    },
    [changed],
  );

  const undoGardening = useCallback(
    async (item: GardeningRecentItem): Promise<boolean> => {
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
    },
    [changed],
  );

  useEffect(() => {
    if (!undoNotice) return;
    if (undoTimer.current) clearTimeout(undoTimer.current);
    undoTimer.current = setTimeout(() => setUndoNotice(null), 4000);
  }, [undoNotice]);

  const hypothesisActions = useMemo(() => new Map((network?.manageActions ?? []).map(item => [item.id, item.actions])), [network]);
  const gardening = state.status === 'ready' ? state.data.gardening : undefined;
  const hasActivity = Boolean(
    network && (network.recentActivity.corrections + network.recentActivity.forgotten > 0 || gardening?.recent.length),
  );
  const erasures = useMemo(() => pendingErasures().map(id => ({ id, blocked: readErasure(id)?.receipt?.blocked === true })), [reloadKey]);

  const sourceLinks = useMemo(() => {
    const map = new Map<string, { href: string; label: string }>();
    if (network?.directives.goal)
      map.set(network.directives.goal.witnessId, { href: `#mn-node-${network.directives.goal.witnessId}`, label: '当前目标' });
    for (const item of network?.directives.items ?? []) {
      map.set(item.id, { href: `#mn-node-${item.id}`, label: item.kind === 'refusal' ? '明确拒绝' : '学习偏好' });
    }
    for (const thread of network?.threads ?? []) {
      if (thread.status === 'unknown') continue;
      const node = { href: `#mn-node-${thread.conceptId}`, label: thread.title };
      map.set(thread.conceptId, node);
      for (const item of thread.misconceptions) map.set(item.id, node);
      for (const attempt of thread.attempts) {
        if (!attempt.href) continue;
        const id = new URL(attempt.href, location.origin).searchParams.get('attempt');
        if (id) map.set(id, { href: memoryReturnHref(attempt.href), label: '原题作答' });
      }
    }
    return map;
  }, [network]);

  const sharedHandlers = {
    hypothesisActions,
    onNavigate,
    onToggleHold: toggleHold,
    onMasteredMute: masteredMute,
    onToggleSticky: runSpec,
    onCorrect: runSpec,
    onForget: forgetWithUndo,
  };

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
              {hasActivity ? `近 7 天 ${network.recentActivity.corrections + network.recentActivity.forgotten} 条更新` : '查看状态记录'}
            </Button>
          )}
        </header>
      )}
      {renderHeaderExtra?.()}
      {state.status === 'loading' && <LoadingIndicator inline label="正在读取学情与记忆…" />}
      {state.status === 'error' && (
        <Banner
          tone="danger"
          action={
            <Button variant="tonal" size="sm" onClick={reload}>
              重新加载
            </Button>
          }
        >
          {state.message}
        </Banner>
      )}

      {state.status === 'ready' && network && (
        <>
          <GardeningHealthBar health={gardening} onOpenLog={() => setDrawerOpen(true)} />
          <KeypointsPreviewCard
            keypoints={network.keypoints}
            expanded={previewExpanded}
            onExpand={() => setPreviewExpanded(v => !v)}
            heldIds={heldIds}
            sourceLinks={sourceLinks}
            {...sharedHandlers}
          />
          <div className="mn-lane-tabs">
            <ConnectedGroup
              role="radiogroup"
              size="sm"
              ariaLabel="三泳道记忆切换"
              value={activeLane}
              onChange={setActiveLane}
              options={[
                { value: 'all', label: '全部三泳道' },
                { value: 'rules', label: `我的规则（${state.data.lanes?.rules.length ?? network.directives.items.length}）` },
                { value: 'growth', label: `我的成长线（${network.threads.filter(t => t.status !== 'unknown').length}）` },
                { value: 'playbooks', label: `对我有用的讲法（${state.data.lanes?.playbooks.length ?? 0}）` },
              ]}
            />
          </div>
          {(activeLane === 'all' || activeLane === 'rules') && (
            <GoalsPrefsSection
              directives={network.directives}
              composeDirectiveSignal={composeDirectiveSignal}
              onCorrect={runSpec}
              onForget={forgetWithUndo}
              onChanged={changed}
              onToggleHold={toggleHold}
              onNavigate={onNavigate}
            />
          )}
          {(activeLane === 'all' || activeLane === 'growth') && (
            <>
              <ThreadCardsSection threads={network.threads} settings={settings} {...sharedHandlers} />
              <UnknownsSection unknowns={network.unknowns} />
            </>
          )}
          {(activeLane === 'all' || activeLane === 'playbooks') && (
            <section className="mn-playbooks" aria-labelledby="mn-playbooks-title">
              <div className="mn-section-head">
                <h2 id="mn-playbooks-title">对我有用的讲法</h2>
              </div>
              {state.data.lanes?.playbooks.length ? (
                <div className="mn-playbook-grid">
                  {state.data.lanes.playbooks.map(pb => (
                    <SurfaceCard key={pb.id} as="article" className={`mn-playbook-card ${pb.held ? 'is-held' : ''}`}>
                      <header className="mn-thread-head">
                        <h3>{pb.strategyId}</h3>
                        <div className="mn-badges">
                          <Chip tone={pb.status === 'verified' ? 'sage' : pb.status === 'anti_pattern' ? 'danger' : 'neutral'}>
                            {pb.status === 'verified' ? '已实证有效' : pb.status === 'anti_pattern' ? '反面教训' : '候选讲法'}
                          </Chip>
                          <Chip tone="neutral">{pb.provenanceLabel}</Chip>
                        </div>
                      </header>
                      {pb.steps.length > 0 && (
                        <ul className="mn-playbook-steps">
                          {pb.steps.slice(0, 3).map((s, i) => (
                            <li key={i}>{s}</li>
                          ))}
                        </ul>
                      )}
                      {pb.counterexamples.length > 0 && <p className="mn-muted">避坑：{pb.counterexamples.join('；')}</p>}
                      <div className="mn-keypoint-actions">
                        <Button variant="text" size="sm" aria-pressed={pb.held} onClick={() => void toggleHold(pb.id, !pb.held)}>
                          {pb.held ? '恢复带入' : '🚫 暂不带入'}
                        </Button>
                      </div>
                    </SurfaceCard>
                  ))}
                </div>
              ) : (
                <p className="mn-empty">完成更多带复盘的练习后，经实证有效的讲法会自动沉淀到这里。</p>
              )}
            </section>
          )}
          <StatusDrawer
            open={drawerOpen}
            onClose={() => setDrawerOpen(false)}
            network={network}
            calibration={state.data.calibration}
            erasures={erasures}
            gardening={gardening}
            undoNotice={undoNotice}
            onUndoGardening={undoGardening}
            onNavigate={onNavigate}
          />
        </>
      )}

      {state.status === 'ready' && !network && <p className="mn-muted">学情与记忆视图暂未就绪，稍后可重试。</p>}
    </section>
  );
}

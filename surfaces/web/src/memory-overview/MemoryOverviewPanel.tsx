import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatLearnerError, requestId } from '../api';
import { latestKey, synchronizeDeletion } from '../deletion-watermark';
import { pendingErasures, readErasure } from '../erasure';
import { Banner, Button, Chip, ConnectedGroup, LoadingIndicator, SurfaceCard, runOptimisticUndoAction } from '../ui';
import { GardeningHealthBar } from './GardeningHealthBar';
import { GoalsPrefsSection } from './GoalsPrefsSection';
import { KeypointsPreviewCard } from './KeypointsPreviewCard';
import { memoryOverviewDefaults, postGardeningUndo, postMasteredMute, postMemoryHold, runActionSpec } from './memory-overview-data';
import { StatusDrawer, UnknownsSection } from './MemoryNetworkExtras';
import { memoryReturnHref, ThreadCardsSection } from './ThreadCardsSection';
import type { MemoryActionSpec, MemoryOverviewPanelProps, MemoryOverviewState } from './types';

const memoryChangeKey = 'mangekyo:memory-change';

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
  const search = typeof location !== 'undefined' ? location.search : '';
  const wantNewDirective = new URLSearchParams(search).get('new') === 'directive';
  const [activeLane, setActiveLane] = useState<'all' | 'rules' | 'growth' | 'playbooks'>(() => (wantNewDirective ? 'rules' : 'all'));
  const [composeDirectiveSignal, setComposeDirectiveSignal] = useState(() => (wantNewDirective ? 1 : 0));
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [error, setError] = useState('');
  const [undoNotice, setUndoNotice] = useState<{ ok: boolean; title: string } | null>(null);
  const undoNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!wantNewDirective) return;
    setActiveLane('rules');
    setComposeDirectiveSignal(n => n + 1);
  }, [wantNewDirective]);

  useEffect(() => () => {
    if (undoNoticeTimer.current) clearTimeout(undoNoticeTimer.current);
  }, []);

  const reload = useCallback(() => setReloadKey(key => key + 1), []);
  const changed = useCallback(() => {
    try { localStorage.setItem(memoryChangeKey, crypto.randomUUID()); } catch {}
    reload();
  }, [reload]);

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === memoryChangeKey || event.key === latestKey) reload();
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
    setState(previous => (previous.status === 'ready' ? previous : { status: 'loading' }));
    fetchJson('/memory/overview')
      .then(data => { if (!cancelled) setState({ status: 'ready', data }); })
      .catch(err => {
        if (cancelled) return;
        const status = (err as Error & { status?: number }).status;
        setState({
          status: 'error',
          code: status === 404 ? 'not-found' : status === 0 ? 'parse' : 'network',
          message: status === 404 ? '学情与记忆服务尚未就绪。' : '暂时无法读取学情与记忆概览。',
        });
      });
    return () => { cancelled = true; };
  }, [fetchJson, initialOverview, reloadKey]);

  const network = state.status === 'ready' ? state.data.memoryNetwork : undefined;
  const heldIds = useMemo(() => new Set(network?.heldIds), [network?.heldIds]);

  const runSpec = useCallback(async (spec: MemoryActionSpec, text?: string) => {
    await runActionSpec({ ...spec, body: { ...spec.body, ...(text ? { text } : {}), requestId: requestId() } });
    changed();
  }, [changed]);

  const masteredMute = useCallback(async (id: string) => {
    await postMasteredMute(id);
    changed();
  }, [changed]);

  const toggleSticky = useCallback(async (spec: MemoryActionSpec) => {
    await runActionSpec({ ...spec, body: { ...spec.body, requestId: requestId() } });
    changed();
  }, [changed]);

  const forgetWithUndo = useCallback(async (spec: MemoryActionSpec, id: string) => {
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
                directives: {
                  ...net.directives,
                  items: net.directives.items.filter(item => item.id !== id),
                },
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
  }, [changed]);

  const toggleHold = useCallback(async (id: string, held: boolean) => {
    await postMemoryHold(id, held);
    changed();
  }, [changed]);

  const undoGardening = useCallback(async (item: import('./types').GardeningRecentItem): Promise<boolean> => {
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

  useEffect(() => {
    if (!undoNotice) return;
    if (undoNoticeTimer.current) clearTimeout(undoNoticeTimer.current);
    undoNoticeTimer.current = setTimeout(() => setUndoNotice(null), 4000);
  }, [undoNotice]);

  const hypothesisActions = useMemo(() => {
    if (state.status !== 'ready') return new Map<string, import('./types').MemoryItemActions>();
    const networkView = state.data.memoryNetwork;
    if (networkView) return new Map(networkView.manageActions.map(item => [item.id, item.actions]));
    return new Map(state.data.hypotheses.map(item => [item.id, item.actions]));
  }, [state]);

  const gardening = state.status === 'ready' ? state.data.gardening : undefined;
  const hasActivity = network
    ? network.recentActivity.corrections + network.recentActivity.forgotten > 0 || Boolean(gardening?.recent.length)
    : false;
  const erasures = useMemo(
    () => pendingErasures().map(id => ({ id, blocked: readErasure(id)?.receipt?.blocked === true })),
    [reloadKey],
  );

  const sourceLinks = useMemo(() => {
    const map = new Map<string, { href: string; label: string }>();
    if (network?.directives.goal) {
      map.set(network.directives.goal.witnessId, { href: '#mn-node-' + network.directives.goal.witnessId, label: '当前目标' });
    }
    for (const item of network?.directives.items ?? []) {
      map.set(item.id, { href: '#mn-node-' + item.id, label: item.kind === 'refusal' ? '明确拒绝' : '学习偏好' });
    }
    for (const thread of network?.threads ?? []) {
      if (thread.status === 'unknown') continue;
      const node = { href: '#mn-node-' + thread.conceptId, label: thread.title };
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
      {error && <Banner tone="danger">{error}</Banner>}
      {state.status === 'loading' && <LoadingIndicator inline label="正在读取学情与记忆…" />}

      {state.status === 'error' && (
        <Banner tone="danger" action={<Button variant="tonal" size="sm" onClick={reload}>重新加载</Button>}>
          {state.message}
        </Banner>
      )}

      {state.status === 'ready' && network && (
        <>
          <GardeningHealthBar health={gardening} onOpenLog={() => setDrawerOpen(true)} onNavigate={onNavigate} />
          <KeypointsPreviewCard
            keypoints={network.keypoints}
            expanded={previewExpanded}
            onExpand={() => setPreviewExpanded(value => !value)}
            heldIds={heldIds}
            sourceLinks={sourceLinks}
            hypothesisActions={hypothesisActions}
            onNavigate={onNavigate}
            onToggleHold={toggleHold}
            onMasteredMute={masteredMute}
            onToggleSticky={toggleSticky}
            onCorrect={runSpec}
            onForget={forgetWithUndo}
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
              <ThreadCardsSection
                threads={network.threads}
                hypothesisActions={hypothesisActions}
                settings={settings}
                onNavigate={onNavigate}
                onToggleHold={toggleHold}
                onMasteredMute={masteredMute}
                onToggleSticky={toggleSticky}
                onCorrect={runSpec}
                onForget={forgetWithUndo}
              />
              <UnknownsSection unknowns={network.unknowns} onNavigate={onNavigate} />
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
                          {pb.steps.slice(0, 3).map((s, idx) => <li key={idx}>{s}</li>)}
                        </ul>
                      )}
                      {pb.counterexamples.length > 0 && (
                        <p className="mn-muted">避坑：{pb.counterexamples.join('；')}</p>
                      )}
                      <div className="mn-keypoint-actions">
                        <Button
                          variant="text"
                          size="sm"
                          aria-pressed={pb.held}
                          onClick={() => void toggleHold(pb.id, !pb.held)}
                        >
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
            activity={network.recentActivity}
            omissions={network.keypointOmissions}
            graph={network.graph}
            calibration={state.data.calibration}
            erasures={erasures}
            gardening={gardening}
            undoNotice={undoNotice}
            onUndoGardening={undoGardening}
            onNavigate={onNavigate}
          />
        </>
      )}

      {state.status === 'ready' && !network && (
        <p className="mn-muted">学情与记忆视图暂未就绪，稍后可重试。</p>
      )}
    </section>
  );
}

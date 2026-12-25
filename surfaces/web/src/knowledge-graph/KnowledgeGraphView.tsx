import { subscribeProposals } from '../proposal-events';
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError } from '../api.ts';
import type { RawMistakeEntry } from '../materials-v2/types';
import { ConceptTraces } from '../ui/ProcessTraceAnchorPill';
import { linkResources } from './resources';
import { Icon } from '../icons.tsx';
import { MathLabel } from '../math-text.tsx';
import {
  Button, Chip, ConnectedGroup, Disclosure, EmptyState, LoadingIndicator, ModalDialog, SideSheet, SurfaceCard, useLiveResource,
} from '../ui';
import { ConceptDetailPanel, MASTERY_TONE } from './ConceptDetailPanel.tsx';
import { ExamDecayTimelineBar, MotifConstellationPanel } from './MotifContrastWidgets.tsx';
import { normalizeKnowledgeGraphResponse, readGraphExtras, type GraphHubKind } from './normalize.ts';
import { buildTreeForest, matchesFilter, masteryLabel, masterySummary, type TreeEntry } from './layout.ts';
import type { KnowledgeGraphNode, KnowledgeGraphResponse, KnowledgeGraphViewProps, MasteryFilter } from './types.ts';
import './knowledge-graph.css';

function useIsDesktop(): boolean {
  const query = '(min-width: 840px)';
  const [desktop, setDesktop] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : true,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(query);
    const onChange = () => setDesktop(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return desktop;
}

function useGraphData(props: KnowledgeGraphViewProps) {
  const options = {
    enabled: props.fetchOnMount !== false && props.data === undefined,
    watchDeletionWatermark: true, refreshOnFocus: true, keepStaleOnError: false,
  };
  const query = new URLSearchParams({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' });
  const graph = useLiveResource({ ...options, subscribe: subscribeProposals, path: `/knowledge/graph?${query}` });
  const reviews = useLiveResource<RawMistakeEntry[]>({ ...options, path: '/review' });
  const raw = props.data ?? graph.data;
  const data = useMemo(() => normalizeKnowledgeGraphResponse(raw), [raw]);
  const extras = useMemo(() => readGraphExtras(raw), [raw]);
  const nodes = useMemo(() => linkResources(data.nodes, props.materials, reviews.data),
    [data.nodes, props.materials, reviews.data]);
  return {
    ...data, nodes, extras, reloadGraph: graph.reload, loading: props.loading ?? graph.loading,
    error: props.error ?? (graph.error instanceof ApiError && graph.error.status === 404 ? null : graph.error?.message),
    incomplete: reviews.error,
  };
}

const TOP_BAR_GAP = 12;

function scrollBehavior(): ScrollBehavior {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
}

function isScrollableY(el: HTMLElement): boolean {
  const overflowY = getComputedStyle(el).overflowY;
  return overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
}

function getStickyTopClearance(detailPane: HTMLElement): number {
  const topBar = detailPane.closest('.product-shell')?.querySelector<HTMLElement>('.app-top-bar')
    ?? document.querySelector<HTMLElement>('.app-top-bar');
  if (topBar) {
    const rect = topBar.getBoundingClientRect();
    if (rect.height > 0) return Math.max(0, rect.bottom) + TOP_BAR_GAP;
  }
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--top-bar-height');
  const parsed = Number.parseFloat(raw);
  return (Number.isFinite(parsed) && parsed > 0 ? parsed : 60) + TOP_BAR_GAP;
}

function computeRevealScrollTop(
  rectTop: number,
  rectBottom: number,
  topClearance: number,
  viewportHeight: number,
): number | null {
  const scrollY = window.scrollY || window.pageYOffset || 0;
  const topAligned = Math.max(0, scrollY + rectTop - topClearance);
  let nextTop: number | null = null;
  if (rectTop < topClearance) {
    nextTop = topAligned;
  } else if (viewportHeight > 0 && rectBottom > viewportHeight) {
    const bottomAligned = Math.max(0, scrollY + rectBottom - viewportHeight + TOP_BAR_GAP);
    nextTop = Math.min(bottomAligned, topAligned);
  }
  if (nextTop === null || Math.abs(nextTop - scrollY) < 1) return null;
  return nextTop;
}

function getDetailTitleRect(anchor: HTMLElement): DOMRect | null {
  const detailPane = anchor.closest('.kg-layout')?.querySelector<HTMLElement>('.kg-detail-pane');
  if (!detailPane) return null;
  const target = detailPane.querySelector<HTMLElement>('.kg-detail-title') ?? detailPane;
  const rect = target.getBoundingClientRect();
  return rect.height > 0 ? rect : null;
}

function scrollRowInPane(row: HTMLElement, behavior: ScrollBehavior, preferPaneScroll: boolean): boolean {
  const pane = row.closest<HTMLElement>('.kg-list-pane');
  if (pane && (preferPaneScroll || isScrollableY(pane))) {
    const paneRect = pane.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    if (paneRect.height <= 0 || rowRect.height <= 0) return false;
    const topClearance = getStickyTopClearance(pane);
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
    const visibleTop = Math.max(paneRect.top, topClearance);
    const visibleBottom = viewportHeight > 0 ? Math.min(paneRect.bottom, viewportHeight) : paneRect.bottom;
    if (visibleBottom > visibleTop && rowRect.top >= visibleTop && rowRect.bottom <= visibleBottom) return false;
    const maxScroll = Math.max(0, pane.scrollHeight - pane.clientHeight);
    let nextRowTop = rowRect.top;
    let nextRowBottom = rowRect.bottom;
    if (maxScroll > 0) {
      const alignTop = visibleBottom > visibleTop ? visibleTop : paneRect.top;
      const alignBottom = visibleBottom > visibleTop ? visibleBottom : paneRect.bottom;
      const alignHeight = alignBottom - alignTop;
      const desiredTop = rowRect.height >= alignHeight
        ? alignTop
        : alignTop + (alignHeight - rowRect.height) / 2;
      const nextTop = Math.max(0, Math.min(maxScroll, pane.scrollTop + (rowRect.top - desiredTop)));
      if (Math.abs(nextTop - pane.scrollTop) >= 1) {
        const scrolledBy = nextTop - pane.scrollTop;
        if (typeof pane.scrollTo === 'function') pane.scrollTo({ top: nextTop, behavior });
        else pane.scrollTop = nextTop;
        nextRowTop -= scrolledBy;
        nextRowBottom -= scrolledBy;
      }
    }
    const rowScrollTop = computeRevealScrollTop(nextRowTop, nextRowBottom, topClearance, viewportHeight);
    if (rowScrollTop === null) return false;
    const scrollY = window.scrollY || window.pageYOffset || 0;
    let nextScrollTop = rowScrollTop;
    if (rowScrollTop < scrollY) {
      const titleRect = getDetailTitleRect(pane);
      if (titleRect) {
        const titleScrollTop = computeRevealScrollTop(titleRect.top, titleRect.bottom, topClearance, viewportHeight);
        if (titleScrollTop !== null && titleScrollTop < nextScrollTop) nextScrollTop = titleScrollTop;
      }
    }
    if (typeof window.scrollTo === 'function') {
      window.scrollTo({ top: nextScrollTop, behavior });
      return true;
    }
    return false;
  }
  row.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior });
  return false;
}

function revealDetailIfOccluded(detailPane: HTMLElement, behavior: ScrollBehavior): void {
  const target = detailPane.querySelector<HTMLElement>('.kg-detail-title') ?? detailPane;
  const rect = target.getBoundingClientRect();
  if (rect.height <= 0) return;
  const topClearance = getStickyTopClearance(detailPane);
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
  const nextTop = computeRevealScrollTop(rect.top, rect.bottom, topClearance, viewportHeight);
  if (nextTop !== null && typeof window.scrollTo === 'function') window.scrollTo({ top: nextTop, behavior });
}

function TreeList({
  flat, nodes, edges, pending, selectedId, onSelect, focusNodeId, dimmedIds, preferPaneScroll, onWindowScrolled,
}: {
  flat: boolean;
  nodes: readonly KnowledgeGraphNode[];
  edges: KnowledgeGraphResponse['edges'];
  pending: KnowledgeGraphResponse['pendingProposals'];
  selectedId: string | null;
  onSelect: (id: string) => void;
  focusNodeId?: string | null | undefined;
  dimmedIds?: ReadonlySet<string>;
  preferPaneScroll: boolean;
  onWindowScrolled?: () => void;
}) {
  const forest = useMemo(() => flat ? buildTreeForest(nodes, [], []) : buildTreeForest(nodes, edges, pending),
    [flat, nodes, edges, pending]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const rootRef = useRef<HTMLDivElement>(null);
  const [limit, setLimit] = useState(60);
  const focused = flat ? forest.findIndex(entry => entry.node.id === focusNodeId) : -1;
  const shown = flat ? forest.slice(0, Math.max(limit, focused + 1)) : forest;

  useEffect(() => {
    if (!focusNodeId) return;
    const ancestors = new Set<string>();
    const walk = (entries: readonly TreeEntry[], trail: readonly string[]): boolean => {
      for (const entry of entries) {
        if (entry.node.id === focusNodeId) {
          trail.forEach(id => ancestors.add(id));
          return true;
        }
        if (walk(entry.children, [...trail, entry.node.id])) return true;
      }
      return false;
    };
    walk(forest, []);
    if (ancestors.size > 0) {
      setCollapsed(curr => {
        if (![...ancestors].some(id => curr.has(id))) return curr;
        const next = new Set(curr);
        ancestors.forEach(id => next.delete(id));
        return next;
      });
    }
    const frame = requestAnimationFrame(() => {
      const row = rootRef.current?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(focusNodeId)}"]`);
      if (row && scrollRowInPane(row, scrollBehavior(), preferPaneScroll)) onWindowScrolled?.();
    });
    return () => cancelAnimationFrame(frame);
  }, [focusNodeId, forest, preferPaneScroll, onWindowScrolled]);

  const toggle = (id: string) =>
    setCollapsed(curr => {
      const next = new Set(curr);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const renderRow = (entry: TreeEntry, depth: number): ReactNode => {
    const { node } = entry;
    const selected = node.id === selectedId;
    const isCollapsed = collapsed.has(node.id);
    const hasChildren = entry.children.length > 0;
    const row = (
      <div
        key={node.id}
        className={`kg-tree-row${selected ? ' kg-tree-row-selected' : ''}${dimmedIds?.has(node.id) ? ' kg-node--strategic-blank' : ''}`}
        data-node-id={node.id}
        style={{ paddingInlineStart: 10 + Math.min(depth, 4) * 16 }}
        role={flat ? 'listitem' : 'treeitem'}
        aria-expanded={hasChildren ? !isCollapsed : undefined}
        aria-selected={flat ? undefined : selected}
        aria-level={flat ? undefined : depth + 1}
      >
        {hasChildren ? (
          <button
            type="button" className="kg-tree-caret" aria-expanded={!isCollapsed}
            aria-label={isCollapsed ? `展开 ${node.title}` : `折叠 ${node.title}`} onClick={() => toggle(node.id)}
          >
            <Icon name="chevron" />
          </button>
        ) : !flat && <span className="kg-tree-caret kg-tree-caret-empty" aria-hidden="true" />}
        <button type="button" className="kg-tree-select" aria-pressed={selected} onClick={() => onSelect(node.id)}>
          <span className="kg-tree-title"><MathLabel text={node.title} />
            {flat && <small className="kg-muted">
              活教材 {node.textbooks.length} · 题目 {node.questions.length} · 错题 {node.mistakes.length} · 原件与笔记 {node.sources.length}
            </small>}
          </span>
          <span className="kg-tree-right">
            {!flat && node.questions.length > 0 && <span className="kg-tree-count tnum">{node.questions.length} 题</span>}
            <Chip tone={MASTERY_TONE[node.mastery.status]}>{masteryLabel(node.mastery.status)}</Chip>
          </span>
        </button>
      </div>
    );
    return hasChildren ? (
      <div key={node.id} className="kg-tree-group">
        {row}
        {!isCollapsed && entry.children.map(child => renderRow(child, depth + 1))}
      </div>
    ) : row;
  };

  if (forest.length === 0) {
    return <EmptyState compact title="当前筛选下没有匹配的概念" description="试试切换掌握状态或清空搜索词。" />;
  }
  return (
    <>
      {shown.length < forest.length && <p className="kg-muted" role="status">
        已显示前 {shown.length} 个，共 {forest.length} 个。搜索覆盖全部匹配的概念与材料。
      </p>}
      <div className="kg-tree" role={flat ? 'list' : 'tree'} aria-label={flat ? '概念列表' : '概念图谱'} ref={rootRef}>
        {shown.map(entry => renderRow(entry, 0))}
      </div>
      {shown.length < forest.length && (
        <Button size="sm" onClick={() => setLimit(shown.length + 60)}>显示更多概念</Button>
      )}
    </>
  );
}

export function KnowledgeGraphView(props: KnowledgeGraphViewProps) {
  const { nodes, edges, pendingProposals: pending, extras, reloadGraph, loading, error, incomplete } = useGraphData(props);
  const isDesktop = useIsDesktop();
  const [filter, setFilter] = useState<MasteryFilter>('all');
  const [hubFilter, setHubFilter] = useState<'all' | GraphHubKind>('all');
  const [viewMode, setViewMode] = useState(props.initialMode ?? 'list');
  const [dialog, setDialog] = useState<'学科' | '筛选' | null>(null);
  const [discipline, setDiscipline] = useState('');
  const [resource, setResource] = useState<'all' | 'textbooks' | 'mistakes'>('all');
  const disciplines = useMemo(() => [...new Set(nodes.map(n => n.discipline))], [nodes]);
  useEffect(() => setViewMode(props.initialMode ?? 'list'), [props.initialMode]);
  const [dayOffset, setDayOffset] = useState<number | null>(null);
  const [dimBlanks, setDimBlanks] = useState(true);
  const [searchText, setSearchText] = useState('');
  const deferredQuery = useDeferredValue(searchText.trim().toLowerCase());
  const [selection, setSelection] = useState<{ id: string | null; seq: number }>({ id: null, seq: 0 });
  const selectedId = selection.id;
  const detailPaneRef = useRef<HTMLElement>(null);
  const revealedSeqRef = useRef(0);
  const selectionSeqRef = useRef(0);
  selectionSeqRef.current = selection.seq;
  const markDetailRevealed = useCallback(() => {
    revealedSeqRef.current = selectionSeqRef.current;
  }, []);
  const appliedFocusRef = useRef<string | null>(null);
  const focusNodeId = props.focusNodeId ?? null;

  const counts = useMemo(() => {
    const c = { all: nodes.length, steady: 0, needsWork: 0, unknown: 0 };
    for (const n of nodes) {
      if (n.mastery.status === 'steady') c.steady += 1;
      else if (n.mastery.status === 'fading' || n.mastery.status === 'fragile') c.needsWork += 1;
      else c.unknown += 1;
    }
    return c;
  }, [nodes]);

  const visibleNodes = useMemo(
    () => nodes.filter(
      n => matchesFilter(n, filter)
        && (hubFilter === 'all' || (extras.meta.get(n.id)?.entityKind ?? 'concept') === hubFilter)
        && (!discipline || n.discipline === discipline)
        && (resource === 'all' || n[resource].length > 0)
        && (!deferredQuery || [n, ...n.questions, ...n.textbooks, ...n.sources, ...n.mistakes]
          .some(item => item.title.toLowerCase().includes(deferredQuery))),
    ),
    [deferredQuery, extras.meta, filter, hubFilter, nodes, discipline, resource],
  );
  const dimmedIds = useMemo(
    () => new Set(dimBlanks ? nodes.filter(n => extras.meta.get(n.id)?.visualRole === 'strategic_blank').map(n => n.id) : []),
    [dimBlanks, extras.meta, nodes],
  );
  const day = Math.min(dayOffset ?? 0, Math.max(0, extras.daily.length - 1));

  const selectNode = (id: string) => {
    if (!visibleNodes.some(node => node.id === id)) {
      setFilter('all');
      setHubFilter('all');
      setResource('all');
      setDiscipline('');
      setSearchText('');
    }
    setSelection(curr => ({ id, seq: curr.seq + 1 }));
  };
  useEffect(() => {
    if (!focusNodeId) {
      appliedFocusRef.current = null;
      return;
    }
    if (appliedFocusRef.current === focusNodeId || !nodes.some(n => n.id === focusNodeId)) return;
    appliedFocusRef.current = focusNodeId;
    selectNode(focusNodeId);
  }, [focusNodeId, nodes]);

  const activeSelectedId = useMemo(() => {
    if (selectedId && visibleNodes.some(n => n.id === selectedId)) return selectedId;
    if (!isDesktop) return null;
    const priority = visibleNodes.find(n => n.mastery.status === 'fragile' || n.mastery.status === 'fading');
    return (priority ?? visibleNodes[0])?.id ?? null;
  }, [isDesktop, selectedId, visibleNodes]);

  const selected = activeSelectedId ? nodes.find(n => n.id === activeSelectedId) ?? null : null;
  const selectedPairs = useMemo(
    () => selected ? extras.pairs.filter(p =>
      p.archetypeId === selected.id || selected.questions.some(q => q.id === p.leftQuestionId || q.id === p.rightQuestionId),
    ) : [],
    [extras.pairs, selected],
  );
  const clearSelection = useCallback(() => setSelection(curr => ({ id: null, seq: curr.seq + 1 })), []);

  useEffect(() => {
    if (!isDesktop || !selectedId || selection.seq === 0 || activeSelectedId !== selectedId) return;
    if (revealedSeqRef.current === selection.seq) return;
    const pane = detailPaneRef.current;
    if (!pane) return;
    const seq = selection.seq;
    let cancelled = false;
    const frame = requestAnimationFrame(() => {
      if (cancelled || detailPaneRef.current !== pane || revealedSeqRef.current === seq) return;
      revealedSeqRef.current = seq;
      revealDetailIfOccluded(pane, scrollBehavior());
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [activeSelectedId, isDesktop, selectedId, selection.seq]);

  if (loading) return <SurfaceCard tone="low" pad="comfortable" aria-busy="true"><LoadingIndicator label="正在整理概念…" /></SurfaceCard>;
  if (error) return <EmptyState title={`概念中心暂时不可用：${error}`} description="稍后再试，或先从教材与题目积累学习记录。" />;
  if (nodes.length === 0) {
    return <>
      <ConceptTraces />
      <EmptyState title="概念中心还在生长中" description="交入教材、题目或笔记后，就能在这里查看概念之间的关系。" />
    </>;
  }

  const detailBody = selected && (
    <ConceptDetailPanel
      key={selected.id} node={selected} nodes={nodes} edges={edges} pending={pending} showTitle={isDesktop}
      onSelectNode={selectNode} settings={props.settings} onNavigate={props.onNavigate}
      onCaptureMaterial={props.onCaptureMaterial} onSelectQuestion={props.onSelectQuestion} onCiteToCompanion={props.onCiteToCompanion}
      onIdeaSaved={() => reloadGraph(true, true)}
      contrastPairs={selectedPairs} shellStrip={extras.meta.get(selected.id)?.shellStrip ?? null}
    />
  );

  return (
    <section className="kg-shell" aria-label="概念中心">
      <header className="kg-toolbar">
        <ConnectedGroup roving size="sm" ariaLabel="概念视图" value={viewMode} onChange={setViewMode}
          options={[{ value: 'list', label: '列表' }, { value: 'graph', label: '图谱' }]} />
        <Button size="sm" variant="tonal" aria-haspopup="dialog" aria-label={`学科：${discipline || '全部'}`}
          onClick={() => setDialog('学科')}><span className="kg-ellipsis">{discipline || '学科'}</span></Button>
        <label className="kg-search">
          <Icon name="search" />
          <input type="search" aria-label="搜索概念与材料" value={searchText}
            onChange={e => setSearchText(e.target.value)} placeholder="搜索" />
        </label>
        <Button size="sm" aria-haspopup="dialog" onClick={() => setDialog('筛选')}>筛选</Button>
      </header>
      <ModalDialog open={dialog !== null} onClose={() => setDialog(null)} title={dialog}
        footer={<Button onClick={() => setDialog(null)}>完成</Button>}>
        {dialog === '学科' ? (
          <ConnectedGroup roving size="sm" className="kg-disciplines" ariaLabel="学科" value={discipline}
            onChange={value => { setDiscipline(value); setDialog(null); }}
            options={['', ...disciplines].map(value => ({ value, label: value || '全部学科' }))} />
        ) : dialog === '筛选' && <div className="kg-stack">
          <ConnectedGroup
            roving size="sm" ariaLabel="掌握状态筛选" value={filter} onChange={setFilter}
            options={[
              { value: 'all', label: '全部', badge: counts.all },
              { value: 'needs-work', label: '待固与薄弱', badge: counts.needsWork || undefined },
              { value: 'steady', label: '已稳', badge: counts.steady || undefined },
              { value: 'unknown', label: masteryLabel('unknown'), badge: counts.unknown || undefined },
            ]}
          />
          <ConnectedGroup
            roving size="sm" ariaLabel="概念类型" value={hubFilter} onChange={setHubFilter}
            options={[{ value: 'all', label: '全部类型' }, { value: 'concept', label: '概念' },
              { value: 'archetype', label: '母题' }, { value: 'method', label: '方法' }]}
          />
          <ConnectedGroup roving size="sm" ariaLabel="关联材料" value={resource} onChange={setResource}
            options={[
              { value: 'all', label: '全部材料' }, { value: 'textbooks', label: '已有活教材' }, { value: 'mistakes', label: '含错题' },
            ]} />
          <ExamDecayTimelineBar
            dayOffset={day}
            target={extras.target}
            estimate={extras.daily[day]}
            maxDays={Math.max(0, extras.daily.length - 1)}
            onReset={dayOffset === null ? undefined : () => setDayOffset(null)}
            {...(extras.targetDate ? { targetDateLabel: extras.targetDate } : {})}
            calmShieldActive={extras.calmShield}
            calmShieldNotice={extras.shieldNotice}
            fireEdgeCount={extras.fireCount}
            dimStrategicBlanks={dimBlanks}
            onDayOffsetChange={setDayOffset}
            onToggleDimStrategicBlanks={setDimBlanks}
          />
        </div>}
      </ModalDialog>
      {incomplete && <p role="status" className="kg-muted">部分关联材料暂时无法读取，当前仅显示已加载的内容。</p>}
      <div className="kg-layout">
        <div className="kg-list-pane">
          <TreeList flat={viewMode === 'list'} nodes={visibleNodes} edges={edges} pending={pending}
            selectedId={activeSelectedId} onSelect={selectNode} focusNodeId={selectedId}
            dimmedIds={dimmedIds} preferPaneScroll={isDesktop} onWindowScrolled={markDetailRevealed} />
          {viewMode === 'graph' && (
            <Disclosure variant="card" lazy summary="跨域母题">
              <MotifConstellationPanel motifs={extras.motifs} onSelectNode={selectNode} allowInvite={!extras.calmShield} />
            </Disclosure>
          )}
          <ConceptTraces />
        </div>
        {isDesktop && detailBody && (
          <aside ref={detailPaneRef} className="kg-detail-pane" aria-label="概念邻域与详情">{detailBody}</aside>
        )}
      </div>

      {!isDesktop && (
        <SideSheet
          open={Boolean(selected)}
          onClose={clearSelection}
          title={selected ? <MathLabel text={selected.title} /> : ''}
          ariaLabel={selected?.title}
          subtitle={selected ? masterySummary(selected) : undefined}
          mobileMode="bottom-sheet"
        >
          {detailBody}
        </SideSheet>
      )}
    </section>
  );
}

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, ApiError } from '../api.ts';
import { Icon } from '../icons.tsx';
import { subscribeNotionConnection } from '../notion-connection-events.ts';
import { Chip, ConnectedGroup, EmptyState, LoadingIndicator, SideSheet, SurfaceCard } from '../ui';
import { ConceptDetailPanel, MASTERY_TONE } from './ConceptDetailPanel.tsx';
import { ExamDecayTimelineBar, MotifConstellationPanel } from './MotifContrastWidgets.tsx';
import { EMPTY_EXTRAS, normalizeKnowledgeGraphResponse, readGraphExtras, type GraphExtras, type GraphHubKind } from './normalize.ts';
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

function useGraphData(props: KnowledgeGraphViewProps, revision: number) {
  const [remote, setRemote] = useState<{
    data: KnowledgeGraphResponse | null;
    extras: GraphExtras;
    loading: boolean;
    error: string | null;
    notFound: boolean;
  }>({ data: null, extras: EMPTY_EXTRAS, loading: false, error: null, notFound: false });

  const fetchOnMount = props.fetchOnMount === true || (props.fetchOnMount !== false && props.data === undefined);
  useEffect(() => {
    if (!fetchOnMount) return;
    let cancelled = false;
    setRemote(prev => ({ ...prev, loading: prev.data === null }));
    api<unknown>('/knowledge/graph')
      .then(result => {
        if (!cancelled) {
          setRemote({
            data: normalizeKnowledgeGraphResponse(result),
            extras: readGraphExtras(result),
            loading: false,
            error: null,
            notFound: false,
          });
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setRemote(prev => error instanceof ApiError && error.status === 404
          ? { data: null, extras: EMPTY_EXTRAS, loading: false, error: null, notFound: true }
          : { ...prev, loading: false, error: error instanceof Error ? error.message : '加载失败' });
      });
    return () => { cancelled = true; };
  }, [fetchOnMount, revision]);

  const propData = useMemo(() => (props.data ? normalizeKnowledgeGraphResponse(props.data) : null), [props.data]);
  const propExtras = useMemo(() => (props.data ? readGraphExtras(props.data) : EMPTY_EXTRAS), [props.data]);
  return props.data !== undefined
    ? { data: propData, extras: propExtras, loading: props.loading === true, error: props.error ?? null, notFound: false }
    : remote;
}

function TreeList({ nodes, edges, pending, selectedId, onSelect, focusNodeId, dimmedIds }: {
  nodes: readonly KnowledgeGraphNode[];
  edges: KnowledgeGraphResponse['edges'];
  pending: KnowledgeGraphResponse['pendingProposals'];
  selectedId: string | null;
  onSelect: (id: string) => void;
  focusNodeId?: string | null | undefined;
  dimmedIds?: ReadonlySet<string>;
}) {
  const forest = useMemo(() => buildTreeForest(nodes, edges, pending), [nodes, edges, pending]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const rootRef = useRef<HTMLDivElement>(null);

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
    requestAnimationFrame(() => {
      const row = rootRef.current?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(focusNodeId)}"]`);
      const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      row?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
    });
  }, [focusNodeId, forest]);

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
        role="treeitem"
        aria-expanded={hasChildren ? !isCollapsed : undefined}
        aria-selected={selected}
      >
        {hasChildren ? (
          <button
            type="button" className="kg-tree-caret" aria-expanded={!isCollapsed}
            aria-label={isCollapsed ? `展开 ${node.title}` : `折叠 ${node.title}`} onClick={() => toggle(node.id)}
          >
            <Icon name="chevron" />
          </button>
        ) : <span className="kg-tree-caret kg-tree-caret-empty" aria-hidden="true" />}
        <button type="button" className="kg-tree-select" onClick={() => onSelect(node.id)}>
          <span className="kg-tree-title kg-ellipsis">{node.title}</span>
          <span className="kg-tree-right">
            {node.counts.questions > 0 && <span className="kg-tree-count tnum">{node.counts.questions} 题</span>}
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
  return <div className="kg-tree" role="tree" aria-label="概念层级列表" ref={rootRef}>{forest.map(entry => renderRow(entry, 0))}</div>;
}

export function KnowledgeGraphView(props: KnowledgeGraphViewProps) {
  const [revision, setRevision] = useState(0);
  useEffect(() => subscribeNotionConnection('rest', () => setRevision(v => v + 1)), []);

  const { data, extras, loading, error, notFound } = useGraphData(props, revision);
  const isDesktop = useIsDesktop();
  const [filter, setFilter] = useState<MasteryFilter>('all');
  const [hubFilter, setHubFilter] = useState<'all' | GraphHubKind>('all');
  const [viewMode, setViewMode] = useState<'tree' | 'motifs'>('tree');
  const [dayOffset, setDayOffset] = useState(0);
  const [dimBlanks, setDimBlanks] = useState(true);
  const [searchText, setSearchText] = useState('');
  const deferredQuery = useDeferredValue(searchText.trim().toLowerCase());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const appliedFocusRef = useRef<string | null>(null);
  const focusNodeId = props.focusNodeId ?? null;

  const nodes = useMemo(() => data?.nodes ?? [], [data]);
  const edges = useMemo(() => data?.edges ?? [], [data]);
  const pending = useMemo(() => data?.pendingProposals ?? [], [data]);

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
        && (!deferredQuery || n.title.toLowerCase().includes(deferredQuery)),
    ),
    [deferredQuery, extras.meta, filter, hubFilter, nodes],
  );
  const dimmedIds = useMemo(
    () => new Set(dimBlanks ? nodes.filter(n => extras.meta.get(n.id)?.visualRole === 'strategic_blank').map(n => n.id) : []),
    [dimBlanks, extras.meta, nodes],
  );
  const crossingCount = useMemo(
    () => nodes.filter(n => {
      if (dimmedIds.has(n.id) || n.mastery.retrievability === null) return false;
      const s = extras.meta.get(n.id)?.stabilityDays ?? (n.mastery.status === 'steady' ? 21 : n.mastery.status === 'fading' ? 7 : 3);
      return n.mastery.retrievability * Math.exp(-dayOffset / s) < 0.7;
    }).length,
    [dayOffset, dimmedIds, extras.meta, nodes],
  );

  const focusedInGraph = focusNodeId ? nodes.find(n => n.id === focusNodeId) ?? null : null;
  useEffect(() => {
    if (!focusNodeId || !focusedInGraph || appliedFocusRef.current === focusNodeId) return;
    appliedFocusRef.current = focusNodeId;
    if (!matchesFilter(focusedInGraph, filter)) setFilter('all');
    setSelectedId(focusedInGraph.id);
  }, [focusNodeId, focusedInGraph, filter]);

  const activeSelectedId = useMemo(() => {
    if (selectedId && nodes.some(n => n.id === selectedId)) return selectedId;
    if (!isDesktop) return null;
    const priority = visibleNodes.find(n => n.mastery.status === 'fragile' || n.mastery.status === 'fading');
    return (priority ?? visibleNodes[0])?.id ?? null;
  }, [isDesktop, nodes, selectedId, visibleNodes]);

  const selected = activeSelectedId ? nodes.find(n => n.id === activeSelectedId) ?? null : null;
  const selectedPairs = useMemo(
    () => (selected ? extras.pairs.filter(p => p.archetypeId === selected.id || p.leftQuestionId === selected.id || p.rightQuestionId === selected.id) : []),
    [extras.pairs, selected],
  );
  const selectNode = useCallback((id: string) => setSelectedId(id), []);
  const selectMotifNode = useCallback((id: string) => {
    setViewMode('tree');
    setSelectedId(id);
  }, []);
  const clearSelection = useCallback(() => setSelectedId(null), []);

  if (loading) return <SurfaceCard tone="low" pad="comfortable" aria-busy="true"><LoadingIndicator label="正在整理知识图谱…" /></SurfaceCard>;
  if (error) return <EmptyState title={`知识图谱暂时不可用：${error}`} description="稍后再试，或先从教材与题目积累学习记录。" />;
  if (notFound || nodes.length === 0) {
    return <EmptyState title="知识图谱还在生长中" description="先从教材、题目或笔记开始学习，系统会逐步整理出概念之间的关系。" />;
  }

  const detailBody = selected && (
    <ConceptDetailPanel
      key={selected.id} node={selected} nodes={nodes} edges={edges} pending={pending} showNeighborhood={isDesktop}
      onSelectNode={selectNode} settings={props.settings} onNavigate={props.onNavigate}
      onCaptureMaterial={props.onCaptureMaterial} onSelectQuestion={props.onSelectQuestion} onCiteToCompanion={props.onCiteToCompanion}
      contrastPairs={selectedPairs} shellStrip={extras.meta.get(selected.id)?.shellStrip ?? null}
    />
  );

  return (
    <section className="kg-shell" aria-label="知识图谱">
      <header className="kg-toolbar">
        <ConnectedGroup
          size="sm" ariaLabel="掌握状态筛选" value={filter} onChange={setFilter}
          options={[
            { value: 'all', label: '全部', badge: counts.all },
            { value: 'needs-work', label: '待固与薄弱', badge: counts.needsWork || undefined },
            { value: 'steady', label: '已稳', badge: counts.steady || undefined },
            { value: 'unknown', label: '尚待核对', badge: counts.unknown || undefined },
          ]}
        />
        <ConnectedGroup
          size="sm" ariaLabel="实体入口" value={hubFilter} onChange={setHubFilter}
          options={[{ value: 'all', label: '全入口' }, { value: 'concept', label: '概念' }, { value: 'archetype', label: '母题' }, { value: 'method', label: '方法' }]}
        />
        <ConnectedGroup
          size="sm" ariaLabel="图谱视图" value={viewMode} onChange={setViewMode}
          options={[{ value: 'tree', label: '学科树' }, { value: 'motifs', label: '跨域母题' }]}
        />
        <label className="kg-search">
          <Icon name="search" />
          <input type="search" aria-label="搜索概念" value={searchText} onChange={e => setSearchText(e.target.value)} placeholder="搜索概念…" />
          {searchText && <button type="button" className="kg-search-clear" aria-label="清除搜索" onClick={() => setSearchText('')}><Icon name="close" /></button>}
        </label>
      </header>

      <ExamDecayTimelineBar
        dayOffset={dayOffset}
        {...(extras.targetDate ? { targetDateLabel: extras.targetDate } : {})}
        calmShieldActive={extras.calmShield}
        calmShieldNotice={extras.shieldNotice}
        crossingCount={crossingCount}
        fireEdgeCount={extras.fireCount}
        dimStrategicBlanks={dimBlanks}
        onDayOffsetChange={setDayOffset}
        onToggleDimStrategicBlanks={setDimBlanks}
      />

      <div className="kg-layout">
        <div className="kg-list-pane">
          {viewMode === 'motifs'
            ? <MotifConstellationPanel motifs={extras.motifs} onSelectNode={selectMotifNode} />
            : <TreeList nodes={visibleNodes} edges={edges} pending={pending} selectedId={activeSelectedId} onSelect={selectNode} focusNodeId={focusedInGraph?.id ?? null} dimmedIds={dimmedIds} />}
        </div>
        {isDesktop && detailBody && <aside className="kg-detail-pane" aria-label="概念邻域与详情">{detailBody}</aside>}
      </div>

      {!isDesktop && (
        <SideSheet open={Boolean(selected)} onClose={clearSelection} title={selected?.title ?? ''}
          subtitle={selected ? masterySummary(selected) : undefined} mobileMode="bottom-sheet">
          {detailBody}
        </SideSheet>
      )}
    </section>
  );
}

import { subscribeProposals } from '../proposal-events';
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError } from '../api.ts';
import type { RawMistakeEntry } from '../materials-v2/types';
import { ConceptTraces } from '../ui/ProcessTraceAnchorPill';
import { linkResources } from './resources';
import { Icon } from '../icons.tsx';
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
    watchDeletionWatermark: true, keepStaleOnError: false,
  };
  const graph = useLiveResource({ ...options, subscribe: subscribeProposals, path: '/knowledge/graph' });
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

function TreeList({ flat, nodes, edges, pending, selectedId, onSelect, focusNodeId, dimmedIds }: {
  flat: boolean;
  nodes: readonly KnowledgeGraphNode[];
  edges: KnowledgeGraphResponse['edges'];
  pending: KnowledgeGraphResponse['pendingProposals'];
  selectedId: string | null;
  onSelect: (id: string) => void;
  focusNodeId?: string | null | undefined;
  dimmedIds?: ReadonlySet<string>;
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
      const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      row?.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
    });
    return () => cancelAnimationFrame(frame);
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
          <span className="kg-tree-title">{node.title}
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
  const [selectedId, setSelectedId] = useState<string | null>(null);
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
  const estimate = dayOffset === null ? extras.target : extras.daily[dayOffset];

  const selectNode = (id: string) => {
    if (!visibleNodes.some(node => node.id === id)) {
      setFilter('all');
      setHubFilter('all');
      setResource('all');
      setDiscipline('');
      setSearchText('');
    }
    setSelectedId(id);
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
  const clearSelection = useCallback(() => setSelectedId(null), []);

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
            dayOffset={dayOffset ?? extras.targetOffset}
            maxDays={Math.max(0, extras.daily.length - 1)}
            onReset={dayOffset === null ? undefined : () => setDayOffset(null)}
            {...(dayOffset === null && extras.targetDate ? { targetDateLabel: extras.targetDate } : {})}
            calmShieldActive={extras.calmShield}
            calmShieldNotice={extras.shieldNotice}
            crossingCount={estimate?.count ?? null}
            unknownCount={estimate?.unknown ?? 0}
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
            selectedId={activeSelectedId} onSelect={selectNode} focusNodeId={selectedId} dimmedIds={dimmedIds} />
          {viewMode === 'graph' && (
            <Disclosure variant="card" lazy summary="跨域母题">
              <MotifConstellationPanel motifs={extras.motifs} onSelectNode={selectNode} allowInvite={!extras.calmShield} />
            </Disclosure>
          )}
          <ConceptTraces />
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

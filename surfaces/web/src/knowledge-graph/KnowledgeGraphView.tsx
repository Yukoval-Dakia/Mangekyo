import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, ApiError, authorIqdbQuestions, describeAuthoringError, describeAuthoringOrigin, generatePersonalTextbook, requestId, workspaceRecordFlow, type AuthoringUiError, type RecordFlowView, type Settings } from '../api.ts';
import { AuthoringFeedback } from '../AuthoringFeedback.tsx';
import { QuestionFormatPicker, useQuestionFormat } from '../QuestionFormatPicker.tsx';
import { SelectionPlanPanel } from '../SelectionPlanPanel.tsx';
import { rememberRoom, rejected, roomPath, writeRoom, type ClassroomWrite } from '../classroom-contract.ts';
import { chatRoute } from '../model-route.ts';
import { attemptVerdictLabel, errorStageLabel, recordKindLabel, relationLabel } from '../learning-labels.ts';
import { Icon } from '../icons.tsx';
import { navigateHref } from '../shared/safe-navigation.ts';
import { isRecord, isUlid, parseQuickPaperResponse } from '../shared/safe-values.ts';
import { subscribeNotionConnection } from '../notion-connection-events.ts';
import { Banner, Button, Chip, ConnectedGroup, Disclosure, EmptyState, LoadingIndicator, SideSheet, SurfaceCard, type ChipTone } from '../ui';
import { HoverPreviewCard } from '../ui/DeepWorkKit.tsx';
import { ExamDecayTimelineBar, MonsterShellStripOverlay, MotifConstellationPanel, PastWorkContrastCard, type ContrastPairView, type MotifCardView, type ShellStripView } from './MotifContrastWidgets.tsx';
import { normalizeKnowledgeGraphResponse } from './normalize.ts';
import {
  basisDescription,
  buildTreeForest,
  edgeKindLabel,
  matchesFilter,
  masteryHint,
  masteryLabel,
  masterySummary,
  relatedEdges,
  type RelatedRef,
  type TreeEntry,
} from './layout.ts';
import type {
  KnowledgeGraphNode,
  KnowledgeGraphResponse,
  KnowledgeGraphViewProps,
  MasteryFilter,
  MasteryStatus,
} from './types.ts';
import './knowledge-graph.css';

const MASTERY_TONE: Readonly<Record<MasteryStatus, ChipTone>> = {
  steady: 'sage',
  fading: 'amber',
  fragile: 'danger',
  unknown: 'neutral',
};

const CONFUSABLE_KINDS = new Set(['contrasts_with', 'confusable', 'contradicts']);

const KG_BASIS_TYPE_LABELS: Readonly<Record<string, string>> = {
  'content.asset': '知识资产',
  'content.textbookPage': '教材页',
  'content.knowledgeEdge': '概念关系',
  'activity.textMaterial': '材料',
  'activity.intakeDocument': '历史纸卷',
  'activity.workbookPaper': '试卷',
  'activity.workbookAttempt': '作答记录',
  'activity.workspaceEntry': '学习条目',
  'activity.studyRecord': '学习记录',
  'learner.belief': '学习认知',
  'learner.misconception': '错因记录',
  'companion.memoryAssertion': '同伴记忆',
  'companion.claim': '同伴断言',
  'plan.goal': '学习目标',
};

function useIsDesktop(): boolean {
  const [desktop, setDesktop] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 840px)').matches
      : true,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(min-width: 840px)');
    const onChange = () => setDesktop(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return desktop;
}

function basisRefParts(value: unknown): { id: string; type?: string } | null {
  if (!isRecord(value)) return null;
  const id = typeof value.id === 'string' ? value.id : '';
  if (!id) return null;
  const type = typeof value.type === 'string' ? value.type : typeof value.kind === 'string' ? value.kind : undefined;
  return { id, ...(type !== undefined ? { type } : {}) };
}

function basisTypeLabel(type: string | undefined): string {
  if (!type) return '学习记录';
  return KG_BASIS_TYPE_LABELS[type] ?? recordKindLabel(type.split('.').at(-1)) ?? '学习记录';
}

function microLessonTopic(node: KnowledgeGraphNode): string {
  const parts = [`围绕知识点「${node.title}」上一节 10 分钟微课`];
  const hint =
    node.mastery.status === 'fragile'
      ? '该点尚薄弱，请先巩固再推进'
      : node.mastery.status === 'fading'
        ? '已学内容待巩固，请安排复习'
        : node.mastery.status === 'unknown'
          ? '掌握情况尚待核对，请先梳理要点'
          : '';
  if (hint) parts.push(hint);
  const details: string[] = [];
  if (node.counts.questions > 0) details.push(`${node.counts.questions} 道关联题`);
  if (node.counts.textbooks > 0) details.push(`${node.counts.textbooks} 个教材块`);
  if (details.length > 0) parts.push(`结合${details.join('、')}展开`);
  return parts.join('，').slice(0, 280);
}

type GraphHubKind = 'concept' | 'archetype' | 'method';
type GraphMeta = { entityKind?: GraphHubKind; visualRole?: 'active' | 'strategic_blank'; stabilityDays?: number | null; shellStrip?: ShellStripView | null };
type GraphExtras = { motifs: readonly MotifCardView[]; pairs: readonly ContrastPairView[]; fireCount: number; calmShield: boolean; shieldNotice: string | null; targetDate: string | undefined; meta: ReadonlyMap<string, GraphMeta> };
const EMPTY_EXTRAS: GraphExtras = { motifs: [], pairs: [], fireCount: 0, calmShield: false, shieldNotice: null, targetDate: undefined, meta: new Map() };

function readGraphExtras(raw: unknown): GraphExtras {
  const r = isRecord(raw) ? raw : {};
  const meta = new Map<string, GraphMeta>();
  if (Array.isArray(r.nodes)) for (const n of r.nodes) if (isRecord(n) && typeof n.id === 'string') meta.set(n.id, n as GraphMeta);
  return {
    motifs: Array.isArray(r.crossDomainMotifs) ? (r.crossDomainMotifs as readonly MotifCardView[]) : [],
    pairs: Array.isArray(r.contrastPairs) ? (r.contrastPairs as readonly ContrastPairView[]) : [],
    fireCount: Array.isArray(r.fireEdges) ? r.fireEdges.length : 0,
    calmShield: Boolean(r.calmShieldActive),
    shieldNotice: typeof r.calmShieldNotice === 'string' ? r.calmShieldNotice : null,
    targetDate: typeof r.examTargetDate === 'string' ? r.examTargetDate.slice(0, 10) : undefined,
    meta,
  };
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
        if (!cancelled) setRemote({ data: normalizeKnowledgeGraphResponse(result), extras: readGraphExtras(result), loading: false, error: null, notFound: false });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof ApiError && error.status === 404) {
          setRemote({ data: null, extras: EMPTY_EXTRAS, loading: false, error: null, notFound: true });
        } else {
          setRemote(prev => ({ ...prev, loading: false, error: error instanceof Error ? error.message : '加载失败' }));
        }
      });
    return () => { cancelled = true; };
  }, [fetchOnMount, revision]);

  const normalizedPropData = useMemo(
    () => (props.data === undefined || props.data === null ? null : normalizeKnowledgeGraphResponse(props.data)),
    [props.data],
  );
  const propExtras = useMemo(() => (props.data ? readGraphExtras(props.data) : EMPTY_EXTRAS), [props.data]);

  if (props.data !== undefined) {
    return { data: normalizedPropData, extras: propExtras, loading: props.loading === true, error: props.error ?? null, notFound: false };
  }
  return remote;
}

function BasisList({
  basisRefs,
  flow,
  onNavigate,
}: {
  basisRefs: readonly unknown[];
  flow: RecordFlowView | null;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const evidence: { key: string; badge: string; label: string; href: string | null }[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of basisRefs.entries()) {
    const parsed = basisRefParts(raw);
    const key = parsed ? `basis:${parsed.id}` : `basis-${index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!parsed) {
      evidence.push({ key, badge: '依据', label: '一条学习依据记录', href: null });
      continue;
    }
    const label = basisTypeLabel(parsed.type);
    const match = flow?.provenance?.find(p => p.id === parsed.id) ?? flow?.derived?.find(p => p.id === parsed.id);
    evidence.push({
      key,
      badge: match?.originBadge?.trim() || label,
      label: match?.title ?? label,
      href: isUlid(parsed.id) ? `/materials/records/${encodeURIComponent(parsed.id)}` : null,
    });
  }
  if (!evidence.length) return <p className="kg-detail-empty">尚无依据记录。</p>;
  return (
    <ul className="kg-basis-list">
      {evidence.map(item => (
        <li key={item.key}>
          {item.href && onNavigate ? (
            <button type="button" className="kg-basis-link" onClick={() => onNavigate(item.href!)}>
              <span className="kg-basis-badge">{item.badge}</span>
              <span className="kg-basis-text">{item.label}</span>
            </button>
          ) : item.href ? (
            <a className="kg-basis-link" href={item.href}>
              <span className="kg-basis-badge">{item.badge}</span>
              <span className="kg-basis-text">{item.label}</span>
            </a>
          ) : (
            <span className="kg-basis-link kg-basis-link--static">
              <span className="kg-basis-badge">{item.badge}</span>
              <span className="kg-basis-text">{item.label}</span>
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

function NeighborColumn({
  title,
  emptyLabel,
  items,
  nodeById,
  onSelect,
}: {
  title: string;
  emptyLabel: string;
  items: readonly RelatedRef[];
  nodeById: ReadonlyMap<string, KnowledgeGraphNode>;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="kg-hop-col">
      <p className="kg-hop-heading">{title}</p>
      {items.length === 0 ? (
        <p className="kg-hop-empty">{emptyLabel}</p>
      ) : (
        <ul className="kg-hop-list">
          {items.map(ref => {
            const target = nodeById.get(ref.id);
            const isConfusable = CONFUSABLE_KINDS.has(ref.kind);
            return (
              <li key={`${ref.id}:${ref.kind}`}>
                <button
                  type="button"
                  className="kg-hop-node"
                  data-confusable={isConfusable || undefined}
                  disabled={!target}
                  onClick={() => target && onSelect(target.id)}
                >
                  <HoverPreviewCard kind="concept" id={ref.id}><span className="kg-hop-node-title">{ref.title}</span></HoverPreviewCard>
                  <span className="kg-hop-node-meta">
                    {ref.pending ? '待核对 · ' : ''}{edgeKindLabel(ref.kind)}
                    {target ? ` · ${masteryLabel(target.mastery.status)}` : ''}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function TreeList({
  nodes, edges, pending, selectedId, onSelect, focusNodeId, dimmedIds,
}: {
  nodes: readonly KnowledgeGraphNode[]; edges: KnowledgeGraphResponse['edges']; pending: KnowledgeGraphResponse['pendingProposals'];
  selectedId: string | null; onSelect: (id: string) => void; focusNodeId?: string | null | undefined; dimmedIds?: ReadonlySet<string>;
}) {
  const forest = useMemo(() => buildTreeForest(nodes, edges, pending), [nodes, edges, pending]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!focusNodeId) return;
    const ancestors = new Set<string>();
    const walk = (entries: readonly TreeEntry[], trail: readonly string[]): boolean => {
      for (const entry of entries) {
        const next = [...trail, entry.node.id];
        if (entry.node.id === focusNodeId) {
          trail.forEach(id => ancestors.add(id));
          return true;
        }
        if (walk(entry.children, next)) return true;
      }
      return false;
    };
    walk(forest, []);
    if (ancestors.size > 0) {
      setCollapsed(current => {
        if (![...ancestors].some(id => current.has(id))) return current;
        const next = new Set(current);
        ancestors.forEach(id => next.delete(id));
        return next;
      });
    }
    requestAnimationFrame(() => {
      const row = rootRef.current?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(focusNodeId)}"]`);
      if (!row) return;
      const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      row.scrollIntoView({ block: 'center', inline: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
    });
  }, [focusNodeId, forest]);

  const toggle = (id: string) => {
    setCollapsed(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const renderRow = (entry: TreeEntry, depth: number): ReactNode => {
    const { node } = entry;
    const selected = node.id === selectedId;
    const isCollapsed = collapsed.has(node.id);
    const hasChildren = entry.children.length > 0;
    const indentPx = 10 + Math.min(depth, 4) * 16;

    const row = (
      <div
        key={node.id}
        className={`kg-tree-row${selected ? ' kg-tree-row-selected' : ''}${dimmedIds?.has(node.id) ? ' kg-node--strategic-blank' : ''}`}
        data-node-id={node.id}
        style={{ paddingInlineStart: indentPx }}
        role="treeitem"
        aria-expanded={hasChildren ? !isCollapsed : undefined}
        aria-selected={selected}
      >
        {hasChildren ? (
          <button
            type="button"
            className="kg-tree-caret"
            aria-expanded={!isCollapsed}
            aria-label={isCollapsed ? `展开 ${node.title}` : `折叠 ${node.title}`}
            onClick={() => toggle(node.id)}
          >
            <Icon name="chevron" />
          </button>
        ) : (
          <span className="kg-tree-caret kg-tree-caret-empty" aria-hidden="true" />
        )}
        <button type="button" className="kg-tree-select" onClick={() => onSelect(node.id)}>
          <span className="kg-tree-title">{node.title}</span>
          <span className="kg-tree-right">
            {node.counts.questions > 0 && <span className="kg-tree-count tnum">{node.counts.questions} 题</span>}
            <Chip tone={MASTERY_TONE[node.mastery.status]}>{masteryLabel(node.mastery.status)}</Chip>
          </span>
        </button>
      </div>
    );

    if (!hasChildren) return row;
    return (
      <div key={node.id} className="kg-tree-group">
        {row}
        {!isCollapsed && entry.children.map(child => renderRow(child, depth + 1))}
      </div>
    );
  };

  if (forest.length === 0) {
    return <EmptyState compact title="当前筛选下没有匹配的概念" description="试试切换掌握状态或清空搜索词。" />;
  }

  return (
    <div className="kg-tree" role="tree" aria-label="概念层级列表" ref={rootRef}>
      {forest.map(entry => renderRow(entry, 0))}
    </div>
  );
}

function ConceptDetailBody({
  node, nodes, edges, pending, showNeighborhood, onSelectNode, settings, onNavigate,
  onCaptureMaterial, onSelectQuestion, onCiteToCompanion, contrastPairs, shellStrip,
}: {
  node: KnowledgeGraphNode; nodes: readonly KnowledgeGraphNode[]; edges: KnowledgeGraphResponse['edges'];
  pending: KnowledgeGraphResponse['pendingProposals']; showNeighborhood: boolean; onSelectNode: (id: string) => void;
  settings?: Settings | null | undefined; onNavigate?: ((href: string) => void) | undefined;
  onCaptureMaterial?: (() => void) | undefined; onSelectQuestion?: ((questionId: string) => void) | undefined;
  onCiteToCompanion?: ((node: KnowledgeGraphNode) => void) | undefined;
  contrastPairs?: readonly ContrastPairView[]; shellStrip?: ShellStripView | null;
}) {
  const nodeById = useMemo(() => new Map(nodes.map(n => [n.id, n])), [nodes]);
  const relations = useMemo(() => relatedEdges(node.id, nodes, edges, pending), [node.id, nodes, edges, pending]);
  const [lesson, setLesson] = useState<{ state: 'idle' } | { state: 'starting' } | { state: 'no-route' } | { state: 'error'; message: string }>({ state: 'idle' });
  const [paper, setPaper] = useState<{ state: 'idle' } | { state: 'drawing' } | { state: 'empty'; message?: string | undefined } | { state: 'error'; message: string }>({ state: 'idle' });
  const [textbook, setTextbook] = useState<{ busy: 'full' | 'cheatsheet' | null; error: AuthoringUiError | null }>({ busy: null, error: null });
  const [authoring, setAuthoring] = useState<{
    busy: boolean;
    error: AuthoringUiError | null;
    href: string;
    origin: string | null;
    fromPool: boolean;
    interactive: boolean;
    selectionPlan: unknown;
  }>({ busy: false, error: null, href: '', origin: null, fromPool: false, interactive: false, selectionPlan: null });
  const [authorFormat, setAuthorFormat] = useQuestionFormat();
  const [flow, setFlow] = useState<RecordFlowView | null>(null);
  const lessonBusy = useRef(false);
  const paperBusy = useRef(false);
  const lessonOp = useRef<ClassroomWrite | undefined>(undefined);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();
    workspaceRecordFlow(node.id, controller.signal)
      .then(result => { if (!controller.signal.aborted) setFlow(result); })
      .catch(() => { if (!controller.signal.aborted) setFlow(null); });
    return () => {
      mountedRef.current = false;
      controller.abort();
    };
  }, [node.id]);

  // 1-hop 上游先修 + 易混邻居（及后继）
  const upstreamPrereqs = useMemo(
    () => relations.upstream.filter(r => !CONFUSABLE_KINDS.has(r.kind)),
    [relations.upstream],
  );
  const confusableAndNext = useMemo(() => {
    const confusableUp = relations.upstream.filter(r => CONFUSABLE_KINDS.has(r.kind));
    const confusableDown = relations.downstream.filter(r => CONFUSABLE_KINDS.has(r.kind));
    const otherDown = relations.downstream.filter(r => !CONFUSABLE_KINDS.has(r.kind));
    const seen = new Set<string>();
    return [...confusableUp, ...confusableDown, ...otherDown].filter(item => {
      const k = `${item.id}:${item.kind}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }, [relations.downstream, relations.upstream]);

  const startMicroLesson = async () => {
    if (lessonBusy.current || lesson.state === 'starting') return;
    const route = settings && chatRoute(settings, 'companion');
    if (!route) { setLesson({ state: 'no-route' }); return; }
    lessonBusy.current = true;
    const op = lessonOp.current ?? { path: '/classrooms', body: { requestId: requestId(), topic: microLessonTopic(node), minutes: 10, route } };
    lessonOp.current = op;
    setLesson({ state: 'starting' });
    try {
      const room = await writeRoom(op);
      lessonOp.current = undefined;
      rememberRoom(room.id, microLessonTopic(node));
      if (!mountedRef.current) return;
      if (onNavigate) onNavigate(roomPath(room.id));
      else setLesson({ state: 'idle' });
    } catch (failure) {
      if (rejected(failure)) lessonOp.current = undefined;
      if (mountedRef.current) setLesson({ state: 'error', message: failure instanceof ApiError ? failure.message : '尚未收到开课回执，可重试。' });
    } finally {
      lessonBusy.current = false;
    }
  };

  const drawQuickPaper = async () => {
    if (paperBusy.current || paper.state === 'drawing') return;
    paperBusy.current = true;
    setPaper({ state: 'drawing' });
    try {
      const result = await api<unknown>(`/knowledge/graph/${encodeURIComponent(node.id)}/quick-paper`, {
        method: 'POST',
        body: { requestId: requestId() },
      });
      if (!mountedRef.current) return;
      const parsed = parseQuickPaperResponse(result, '');
      if (parsed.kind === 'paper') {
        if (onNavigate) onNavigate(`/papers/${encodeURIComponent(parsed.paperId)}`);
        else setPaper({ state: 'idle' });
      } else {
        setPaper({ state: 'empty', message: parsed.message || undefined });
      }
    } catch (failure) {
      if (!mountedRef.current) return;
      if (failure instanceof ApiError && failure.status === 404) setPaper({ state: 'empty' });
      else setPaper({ state: 'error', message: failure instanceof Error ? failure.message : '抽题暂时失败，请稍后重试。' });
    } finally {
      paperBusy.current = false;
    }
  };

  const generateTextbook = async (mode: 'full' | 'cheatsheet') => {
    if (textbook.busy) return;
    setTextbook({ busy: mode, error: null });
    try {
      const result = await generatePersonalTextbook({ requestId: requestId(), conceptId: node.id, topic: node.title, mode });
      if (!result.href) throw new Error('教材生成回执未包含可打开的地址。');
      if (mountedRef.current) navigateHref(result.href, onNavigate);
    } catch (failure) {
      if (mountedRef.current) setTextbook({ busy: null, error: describeAuthoringError(failure) });
    }
  };

  const authorGapPaper = async () => {
    if (authoring.busy) return;
    setAuthoring({ busy: true, error: null, href: '', origin: null, fromPool: false, interactive: false, selectionPlan: null });
    try {
      const result = await authorIqdbQuestions({ requestId: requestId(), mode: 'concept_gap', conceptId: node.id, count: 2, issuePaper: true, format: authorFormat });
      if (!mountedRef.current) return;
      const paperHref = result.paperHref || (result.paperId ? `/papers/${encodeURIComponent(result.paperId)}` : '');
      const questionHref = result.questions[0]?.href ?? '';
      const nextHref = paperHref || questionHref;
      if (!result.selectionPlan && paperHref) {
        navigateHref(paperHref, onNavigate);
        return;
      }
      if (!nextHref) throw new Error('出题回执未包含可打开的题目或试卷。');
      setAuthoring({
        busy: false,
        error: null,
        href: nextHref,
        origin: describeAuthoringOrigin(result),
        fromPool: result.source === 'variant_pool',
        interactive: result.questions.some(q => q.format === 'interactive'),
        selectionPlan: result.selectionPlan ?? null,
      });
    } catch (failure) {
      if (mountedRef.current) {
        setAuthoring(prev => ({ ...prev, busy: false, error: describeAuthoringError(failure) }));
      }
    }
  };

  const statsLine = [
    node.counts.questions > 0 ? `${node.counts.questions} 道关联题` : null,
    node.counts.textbooks > 0 ? `${node.counts.textbooks} 个教材块` : null,
    node.counts.notes > 0 ? `${node.counts.notes} 条笔记` : null,
    node.counts.notionBlocks > 0 ? `${node.counts.notionBlocks} 处 Notion` : null,
  ].filter(Boolean).join(' · ') || '暂无关联材料';

  const paperReview = node.mastery.recentPaperReview;
  const hasFlowEvidence = Boolean(
    flow && (flow.provenance?.length || flow.derived?.length || flow.attempts.length || flow.misconceptions.length || flow.discussions.length),
  );

  return (
    <div className="kg-detail-body">
      {/* 焦点概念摘要 + 1-hop 上游先修与易混邻居轻量视图 */}
      {showNeighborhood ? (
        <SurfaceCard tone="low" pad="comfortable" className="kg-hop-stage" aria-label="1 跳概念邻域">
          <NeighborColumn
            title="上游先修（1-hop）"
            emptyLabel="当前概念为基础起点，暂无上游先修"
            items={upstreamPrereqs}
            nodeById={nodeById}
            onSelect={onSelectNode}
          />
          <SurfaceCard tone="lowest" pad="comfortable" className="kg-hop-center">
            <Chip tone={MASTERY_TONE[node.mastery.status]}>{masterySummary(node)}</Chip>
            <h3 className="kg-detail-title">{node.title}</h3>
            <p className="kg-detail-hint">{masteryHint(node.mastery.status)}</p>
            <p className="kg-detail-stats-line tnum">{statsLine}</p>
          </SurfaceCard>
          <NeighborColumn
            title="易混邻居与后继"
            emptyLabel="暂无易混或下游概念"
            items={confusableAndNext}
            nodeById={nodeById}
            onSelect={onSelectNode}
          />
        </SurfaceCard>
      ) : (
        <div className="kg-mobile-focus">
          <Chip tone={MASTERY_TONE[node.mastery.status]}>{masterySummary(node)}</Chip>
          <p className="kg-detail-hint">{masteryHint(node.mastery.status)}</p>
          <p className="kg-detail-stats-line tnum">{statsLine}</p>
          {(upstreamPrereqs.length > 0 || confusableAndNext.length > 0) && (
            <div className="kg-mobile-neighbors">
              {upstreamPrereqs.length > 0 && (
                <NeighborColumn title="上游先修" emptyLabel="" items={upstreamPrereqs} nodeById={nodeById} onSelect={onSelectNode} />
              )}
              {confusableAndNext.length > 0 && (
                <NeighborColumn title="易混邻居与后继" emptyLabel="" items={confusableAndNext} nodeById={nodeById} onSelect={onSelectNode} />
              )}
            </div>
          )}
        </div>
      )}

      {/* 唯一主 CTA + 克制次级行动 */}
      <div className="kg-detail-actions">
        <Button variant="filled" loading={lesson.state === 'starting'} onClick={() => void startMicroLesson()}>
          {lesson.state === 'starting' ? '正在开课…' : '开 10 分钟微课'}
        </Button>
        <Button variant="tonal" loading={paper.state === 'drawing'} onClick={() => void drawQuickPaper()}>
          {paper.state === 'drawing' ? '正在抽题…' : '抽题自测'}
        </Button>
        <Button variant="outlined" size="sm" loading={textbook.busy === 'full'} disabled={textbook.busy !== null} onClick={() => void generateTextbook('full')}>
          生成活教材
        </Button>
        <Button variant="outlined" size="sm" loading={textbook.busy === 'cheatsheet'} disabled={textbook.busy !== null} onClick={() => void generateTextbook('cheatsheet')}>
          速查页
        </Button>
        {onSelectQuestion && node.counts.questions > 0 && (
          <Button variant="text" size="sm" onClick={() => onSelectQuestion(node.id)}>查看关联题</Button>
        )}
        {onCiteToCompanion && (
          <Button variant="text" size="sm" onClick={() => onCiteToCompanion(node)}>引用到同伴</Button>
        )}
        {onNavigate && (
          <Button variant="text" size="sm" onClick={() => onNavigate(`/materials/records/${encodeURIComponent(node.id)}`)}>
            完整脉络
          </Button>
        )}
      </div>

      {lesson.state === 'no-route' && (
        <Banner tone="amber" action={onNavigate ? <Button variant="text" size="sm" onClick={() => onNavigate('/me?section=models')}>去设置</Button> : undefined}>
          尚未配置教学模型，先去设置后即可开课。
        </Banner>
      )}
      {lesson.state === 'starting' && <Banner tone="info">正在为你开课；首次生成课堂通常需要一到两分钟，请勿重复点击。</Banner>}
      {lesson.state === 'error' && <Banner tone="danger">开课未完成：{lesson.message}，可直接重试。</Banner>}
      {paper.state === 'error' && <Banner tone="danger">{paper.message}，可直接重试。</Banner>}
      {textbook.busy && <Banner tone="info">正在生成个人活教材，请稍候。</Banner>}
      {textbook.error && <AuthoringFeedback error={textbook.error} className="m3-banner" linkClassName="kg-detail-link" onNavigate={onNavigate} />}

      {paper.state === 'empty' && (
        <SurfaceCard tone="low" pad="compact" className="kg-detail-card">
          <p className="kg-detail-card-title">该知识点暂无题库题</p>
          {paper.message && <p className="kg-detail-card-sub">{paper.message}</p>}
          <QuestionFormatPicker value={authorFormat} onChange={setAuthorFormat} disabled={authoring.busy} compact />
          <div className="kg-detail-card-actions">
            <Button variant="filled" size="sm" loading={authoring.busy} onClick={() => void authorGapPaper()}>
              {authoring.busy ? '正在补题组卷…' : '按该概念 AI 补题并组卷'}
            </Button>
            {onCaptureMaterial && (
              <Button variant="text" size="sm" onClick={onCaptureMaterial}>+ 交入练习</Button>
            )}
          </div>
          {authoring.error && <AuthoringFeedback error={authoring.error} className="m3-banner" linkClassName="kg-detail-link" onNavigate={onNavigate} />}
          {authoring.href && (
            <Banner tone="sage" action={<Button variant="tonal" size="sm" href={authoring.href} onNavigate={onNavigate}>{authoring.selectionPlan ? '打开练习' : '打开首题'}</Button>}>
              {authoring.origin ? `${authoring.origin} · ` : ''}
              {authoring.fromPool ? '已备好新题。' : '已生成新题。'}{authoring.interactive ? '（含交互画板题）' : ''}
            </Banner>
          )}
          {authoring.selectionPlan ? <SelectionPlanPanel source={authoring.selectionPlan} onNavigate={onNavigate} /> : null}
        </SurfaceCard>
      )}

      <PastWorkContrastCard pairs={contrastPairs ?? []} {...(onSelectQuestion ? { onSelectQuestion } : {})} />
      <MonsterShellStripOverlay strip={shellStrip} {...(onNavigate ? { onNavigate } : {})} />

      {/* 依据与溯源默认折叠懒渲染，避免 1200px 瀑布 */}
      <Disclosure variant="card" lazy summary={`独立作答掌握度依据 · ${basisDescription(node.mastery.basisRefs)}`}>
        <BasisList basisRefs={node.mastery.basisRefs} flow={flow} onNavigate={onNavigate} />
      </Disclosure>

      {paperReview && (
        <Disclosure variant="card" lazy summary={`历史纸卷核对（独立性未知 · ${paperReview.correct} 对 / ${paperReview.incorrect} 错）`}>
          <BasisList basisRefs={paperReview.basisRefs} flow={flow} onNavigate={onNavigate} />
        </Disclosure>
      )}

      {hasFlowEvidence && flow && (
        <Disclosure variant="card" lazy summary="来源溯源与证据记录">
          <div className="kg-prov-stack">
            {flow.provenance && flow.provenance.length > 0 && (
              <ul className="kg-prov-list">
                {flow.provenance.map(entry => (
                  <li key={entry.id}>
                    <a className="kg-prov-link" href={entry.href || undefined}>
                      <span className="kg-basis-badge">{entry.originBadge?.trim() || '来源'}</span>
                      <span className="kg-prov-title">{entry.title}</span>
                      {relationLabel(entry.relation) && <span className="kg-prov-meta">{relationLabel(entry.relation)}</span>}
                    </a>
                  </li>
                ))}
              </ul>
            )}
            {flow.attempts.length > 0 && (
              <ul className="kg-prov-list">
                {flow.attempts.slice(0, 4).map(a => (
                  <li key={`${a.attemptId}:${a.itemId}`}>
                    <a className="kg-prov-link" href={a.href}>
                      <Chip tone={a.verdict === 'correct' ? 'sage' : a.verdict === 'incorrect' ? 'amber' : 'neutral'}>{attemptVerdictLabel(a.verdict)}</Chip>
                      <span className="kg-prov-title">{a.paperTitle}</span>
                      {a.errorStage && <span className="kg-prov-meta">{errorStageLabel(a.errorStage)}</span>}
                    </a>
                  </li>
                ))}
              </ul>
            )}
            {flow.misconceptions.length > 0 && (
              <ul className="kg-prov-list">
                {flow.misconceptions.slice(0, 3).map(item => (
                  <li key={item.id}>
                    <a className="kg-prov-link" href={item.evidenceHref || undefined}>
                      <Chip tone="amber">错因</Chip>
                      <span className="kg-prov-title">{item.summary}</span>
                    </a>
                  </li>
                ))}
              </ul>
            )}
            {flow.discussions.length > 0 && (
              <ul className="kg-prov-list">
                {flow.discussions.slice(0, 3).map(item => (
                  <li key={`${item.sessionId}:${item.turnId}`}>
                    <a className="kg-prov-link" href={item.href}>
                      <span className="kg-basis-badge">对话</span>
                      <span className="kg-prov-title">{item.title}</span>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Disclosure>
      )}
    </div>
  );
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
    let steady = 0;
    let needsWork = 0;
    let unknown = 0;
    for (const node of nodes) {
      if (node.mastery.status === 'steady') steady += 1;
      else if (node.mastery.status === 'fading' || node.mastery.status === 'fragile') needsWork += 1;
      else unknown += 1;
    }
    return { all: nodes.length, steady, needsWork, unknown };
  }, [nodes]);

  const visibleNodes = useMemo(
    () =>
      nodes.filter(
        node =>
          matchesFilter(node, filter) &&
          (hubFilter === 'all' || (extras.meta.get(node.id)?.entityKind ?? 'concept') === hubFilter) &&
          (!deferredQuery || node.title.toLowerCase().includes(deferredQuery)),
      ),
    [deferredQuery, extras.meta, filter, hubFilter, nodes],
  );
  const dimmedIds = useMemo(() => new Set(dimBlanks ? nodes.filter(n => extras.meta.get(n.id)?.visualRole === 'strategic_blank').map(n => n.id) : []), [dimBlanks, extras.meta, nodes]);
  const crossingCount = useMemo(() => nodes.filter(n => !dimmedIds.has(n.id) && n.mastery.retrievability !== null && n.mastery.retrievability * Math.exp(-dayOffset / (extras.meta.get(n.id)?.stabilityDays ?? (n.mastery.status === 'steady' ? 21 : n.mastery.status === 'fading' ? 7 : 3))) < 0.7).length, [dayOffset, dimmedIds, extras.meta, nodes]);

  const focusedInGraph = focusNodeId ? nodes.find(node => node.id === focusNodeId) ?? null : null;
  useEffect(() => {
    if (!focusNodeId || !focusedInGraph) return;
    if (appliedFocusRef.current === focusNodeId) return;
    appliedFocusRef.current = focusNodeId;
    if (!matchesFilter(focusedInGraph, filter)) setFilter('all');
    setSelectedId(focusedInGraph.id);
  }, [focusNodeId, focusedInGraph, filter]);

  // 桌面端自动选中首个可见节点（优先薄弱/待固），右侧 1-hop 邻域即刻可用
  const activeSelectedId = useMemo(() => {
    if (selectedId && nodes.some(n => n.id === selectedId)) return selectedId;
    if (!isDesktop) return null;
    const priority = visibleNodes.find(n => n.mastery.status === 'fragile' || n.mastery.status === 'fading');
    return (priority ?? visibleNodes[0])?.id ?? null;
  }, [isDesktop, nodes, selectedId, visibleNodes]);

  const selected = activeSelectedId ? nodes.find(n => n.id === activeSelectedId) ?? null : null;
  const selectedPairs = useMemo(() => (selected ? extras.pairs.filter(p => p.archetypeId === selected.id || p.leftQuestionId === selected.id || p.rightQuestionId === selected.id) : []), [extras.pairs, selected]);
  const selectNode = useCallback((id: string) => setSelectedId(id), []);
  const selectMotifNode = useCallback((id: string) => {
    setViewMode('tree');
    setSelectedId(id);
  }, []);
  const clearSelection = useCallback(() => setSelectedId(null), []);

  if (loading) {
    return (
      <SurfaceCard tone="low" pad="comfortable" aria-busy="true">
        <LoadingIndicator label="正在整理知识图谱…" />
      </SurfaceCard>
    );
  }
  if (error) {
    return <EmptyState title={`知识图谱暂时不可用：${error}`} description="稍后再试，或先从教材与题目积累学习记录。" />;
  }
  if (notFound || nodes.length === 0) {
    return <EmptyState title="知识图谱还在生长中" description="先从教材、题目或笔记开始学习，系统会逐步整理出概念之间的关系。" />;
  }

  return (
    <section className="kg-shell" aria-label="知识图谱">
      <header className="kg-toolbar">
        <ConnectedGroup
          size="sm"
          ariaLabel="掌握状态筛选"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: '全部', badge: counts.all },
            { value: 'needs-work', label: '待固与薄弱', badge: counts.needsWork || undefined },
            { value: 'steady', label: '已稳', badge: counts.steady || undefined },
            { value: 'unknown', label: '尚待核对', badge: counts.unknown || undefined },
          ]}
        />
        <ConnectedGroup size="sm" ariaLabel="实体入口" value={hubFilter} onChange={setHubFilter} options={[{ value: 'all', label: '全入口' }, { value: 'concept', label: '概念' }, { value: 'archetype', label: '母题' }, { value: 'method', label: '方法' }]} />
        <ConnectedGroup size="sm" ariaLabel="图谱视图" value={viewMode} onChange={setViewMode} options={[{ value: 'tree', label: '学科树' }, { value: 'motifs', label: '跨域母题' }]} />
        <label className="kg-search">
          <Icon name="search" />
          <input
            type="search"
            aria-label="搜索概念"
            value={searchText}
            onChange={e => setSearchText(e.target.value)}
            placeholder="搜索概念…"
          />
          {searchText && (
            <button type="button" className="kg-search-clear" aria-label="清除搜索" onClick={() => setSearchText('')}>
              <Icon name="close" />
            </button>
          )}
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
          {viewMode === 'motifs' ? (
            <MotifConstellationPanel motifs={extras.motifs} onSelectNode={selectMotifNode} />
          ) : (
            <TreeList nodes={visibleNodes} edges={edges} pending={pending} selectedId={activeSelectedId} onSelect={selectNode} focusNodeId={focusedInGraph?.id ?? null} dimmedIds={dimmedIds} />
          )}
        </div>

        {isDesktop && selected && (
          <aside className="kg-detail-pane" aria-label="概念邻域与详情">
            <ConceptDetailBody
              key={selected.id} node={selected} nodes={nodes} edges={edges} pending={pending} showNeighborhood
              onSelectNode={selectNode} settings={props.settings} onNavigate={props.onNavigate}
              onCaptureMaterial={props.onCaptureMaterial} onSelectQuestion={props.onSelectQuestion} onCiteToCompanion={props.onCiteToCompanion}
              contrastPairs={selectedPairs} shellStrip={extras.meta.get(selected.id)?.shellStrip ?? null}
            />
          </aside>
        )}
      </div>

      {!isDesktop && (
        <SideSheet
          open={Boolean(selected)}
          onClose={clearSelection}
          title={selected?.title ?? ''}
          subtitle={selected ? masterySummary(selected) : undefined}
          mobileMode="bottom-sheet"
        >
          {selected && (
            <ConceptDetailBody
              key={selected.id} node={selected} nodes={nodes} edges={edges} pending={pending} showNeighborhood={false}
              onSelectNode={selectNode} settings={props.settings} onNavigate={props.onNavigate}
              onCaptureMaterial={props.onCaptureMaterial} onSelectQuestion={props.onSelectQuestion} onCiteToCompanion={props.onCiteToCompanion}
              contrastPairs={selectedPairs} shellStrip={extras.meta.get(selected.id)?.shellStrip ?? null}
            />
          )}
        </SideSheet>
      )}
    </section>
  );
}

export function KnowledgeGraphPanel(props: KnowledgeGraphViewProps) {
  return <KnowledgeGraphView {...props} />;
}

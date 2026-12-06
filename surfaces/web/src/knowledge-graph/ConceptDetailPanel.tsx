import { useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  ApiError,
  authorIqdbQuestions,
  describeAuthoringError,
  describeAuthoringOrigin,
  generatePersonalTextbook,
  requestId,
  workspaceRecordFlow,
  type AuthoringUiError,
  type QuestionSelectionPlan,
  type RecordFlowView,
  type Settings,
} from '../api.ts';
import { AuthoringFeedback } from '../AuthoringFeedback.tsx';
import { rememberRoom, rejected, roomPath, writeRoom, type ClassroomWrite } from '../classroom-contract.ts';
import { attemptVerdictLabel, errorStageLabel, recordKindLabel, relationLabel } from '../learning-labels.ts';
import { chatRoute } from '../model-route.ts';
import { QuestionFormatPicker, useQuestionFormat } from '../QuestionFormatPicker.tsx';
import { SelectionPlanPanel } from '../SelectionPlanPanel.tsx';
import { navigateHref } from '../shared/safe-navigation.ts';
import { isRecord, isUlid, parseQuickPaperResponse } from '../shared/safe-values.ts';
import { Banner, Button, Chip, Disclosure, SurfaceCard, type ChipTone } from '../ui';
import { HoverPreviewCard } from '../ui/DeepWorkKit.tsx';
import {
  basisDescription,
  edgeKindLabel,
  masteryHint,
  masteryLabel,
  masterySummary,
  microLessonTopic,
  relatedEdges,
  type RelatedRef,
} from './layout.ts';
import { MonsterShellStripOverlay, PastWorkContrastCard, type ContrastPairView, type ShellStripView } from './MotifContrastWidgets.tsx';
import type { KnowledgeGraphNode, KnowledgeGraphResponse, MasteryStatus } from './types.ts';

export const MASTERY_TONE: Readonly<Record<MasteryStatus, ChipTone>> = {
  steady: 'sage',
  fading: 'amber',
  fragile: 'danger',
  unknown: 'neutral',
};
const CONFUSABLE_KINDS = new Set(['contrasts_with', 'confusable', 'contradicts']);
const BASIS_SPECIAL: Readonly<Record<string, string>> = {
  'content.asset': '知识资产',
  'content.textbookPage': '教材页',
  'content.knowledgeEdge': '概念关系',
  'activity.intakeDocument': '历史纸卷',
  'learner.belief': '学习认知',
  'companion.memoryAssertion': '同伴记忆',
  'companion.claim': '同伴断言',
};

function BasisList({
  basisRefs,
  flow,
  onNavigate,
}: {
  basisRefs: readonly unknown[];
  flow: RecordFlowView | null;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const seen = new Set<string>();
  const evidence = basisRefs.flatMap((raw, index) => {
    const id = isRecord(raw) && typeof raw.id === 'string' ? raw.id : '';
    const key = id ? `basis:${id}` : `basis-${index}`;
    if (seen.has(key)) return [];
    seen.add(key);
    if (!id) return [{ key, badge: '依据', label: '一条学习依据记录', href: null }];
    const type =
      isRecord(raw) && typeof raw.type === 'string' ? raw.type : isRecord(raw) && typeof raw.kind === 'string' ? raw.kind : undefined;
    const label = (type && (BASIS_SPECIAL[type] ?? recordKindLabel(type.split('.').at(-1)))) || '学习记录';
    const match = flow?.provenance?.find(p => p.id === id) ?? flow?.derived?.find(p => p.id === id);
    return [
      {
        key,
        badge: match?.originBadge?.trim() || label,
        label: match?.title ?? label,
        href: isUlid(id) ? `/materials/records/${encodeURIComponent(id)}` : null,
      },
    ];
  });
  if (!evidence.length) return <p className="kg-muted">尚无依据记录。</p>;
  return (
    <ul className="kg-row-list">
      {evidence.map(item => {
        const inner = (
          <>
            <span className="m3-chip">{item.badge}</span>
            <span className="kg-ellipsis">{item.label}</span>
          </>
        );
        return (
          <li key={item.key}>
            {item.href && onNavigate ? (
              <button type="button" className="kg-row-link" onClick={() => onNavigate(item.href!)}>
                {inner}
              </button>
            ) : item.href ? (
              <a className="kg-row-link" href={item.href}>
                {inner}
              </a>
            ) : (
              <span className="kg-row-link kg-row-link--static">{inner}</span>
            )}
          </li>
        );
      })}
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
      {!items.length ? (
        <p className="kg-hop-empty">{emptyLabel}</p>
      ) : (
        <ul className="kg-hop-list">
          {items.map(ref => {
            const target = nodeById.get(ref.id);
            return (
              <li key={`${ref.id}:${ref.kind}`}>
                <button
                  type="button"
                  className="kg-hop-node"
                  data-confusable={CONFUSABLE_KINDS.has(ref.kind) || undefined}
                  disabled={!target}
                  onClick={() => target && onSelect(target.id)}
                >
                  <HoverPreviewCard kind="concept" id={ref.id}>
                    <span className="kg-hop-node-title">{ref.title}</span>
                  </HoverPreviewCard>
                  <span className="kg-hop-node-meta">
                    {ref.pending ? '待核对 · ' : ''}
                    {edgeKindLabel(ref.kind)}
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

type AuthoringState = {
  busy: boolean;
  error: AuthoringUiError | null;
  href: string;
  origin: string | null;
  fromPool: boolean;
  interactive: boolean;
  selectionPlan: QuestionSelectionPlan | null;
};
const IDLE_AUTHORING: AuthoringState = {
  busy: false,
  error: null,
  href: '',
  origin: null,
  fromPool: false,
  interactive: false,
  selectionPlan: null,
};

export function ConceptDetailPanel({
  node,
  nodes,
  edges,
  pending,
  showNeighborhood,
  onSelectNode,
  settings,
  onNavigate,
  onCaptureMaterial,
  onSelectQuestion,
  onCiteToCompanion,
  contrastPairs,
  shellStrip,
}: {
  node: KnowledgeGraphNode;
  nodes: readonly KnowledgeGraphNode[];
  edges: KnowledgeGraphResponse['edges'];
  pending: KnowledgeGraphResponse['pendingProposals'];
  showNeighborhood: boolean;
  onSelectNode: (id: string) => void;
  settings?: Settings | null | undefined;
  onNavigate?: ((href: string) => void) | undefined;
  onCaptureMaterial?: (() => void) | undefined;
  onSelectQuestion?: ((questionId: string) => void) | undefined;
  onCiteToCompanion?: ((node: KnowledgeGraphNode) => void) | undefined;
  contrastPairs?: readonly ContrastPairView[];
  shellStrip?: ShellStripView | null;
}) {
  const nodeById = useMemo(() => new Map(nodes.map(n => [n.id, n])), [nodes]);
  const relations = useMemo(() => relatedEdges(node.id, nodes, edges, pending), [node.id, nodes, edges, pending]);
  const [lesson, setLesson] = useState<{ state: 'idle' | 'starting' | 'no-route' } | { state: 'error'; message: string }>({
    state: 'idle',
  });
  const [paper, setPaper] = useState<
    { state: 'idle' | 'drawing' } | { state: 'empty'; message?: string | undefined } | { state: 'error'; message: string }
  >({ state: 'idle' });
  const [textbook, setTextbook] = useState<{ busy: 'full' | 'cheatsheet' | null; error: AuthoringUiError | null }>({
    busy: null,
    error: null,
  });
  const [authoring, setAuthoring] = useState<AuthoringState>(IDLE_AUTHORING);
  const [authorFormat, setAuthorFormat] = useQuestionFormat();
  const [flow, setFlow] = useState<RecordFlowView | null>(null);
  const lessonOp = useRef<ClassroomWrite | undefined>(undefined);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    const ctrl = new AbortController();
    workspaceRecordFlow(node.id, ctrl.signal).then(
      res => {
        if (!ctrl.signal.aborted) setFlow(res);
      },
      () => {
        if (!ctrl.signal.aborted) setFlow(null);
      },
    );
    return () => {
      mounted.current = false;
      ctrl.abort();
    };
  }, [node.id]);

  const upstreamPrereqs = useMemo(() => relations.upstream.filter(r => !CONFUSABLE_KINDS.has(r.kind)), [relations.upstream]);
  const confusableAndNext = useMemo(() => {
    const seen = new Set<string>();
    return [
      ...relations.upstream.filter(r => CONFUSABLE_KINDS.has(r.kind)),
      ...relations.downstream.filter(r => CONFUSABLE_KINDS.has(r.kind)),
      ...relations.downstream.filter(r => !CONFUSABLE_KINDS.has(r.kind)),
    ].filter(item => {
      const k = `${item.id}:${item.kind}`;
      return seen.has(k) ? false : (seen.add(k), true);
    });
  }, [relations.downstream, relations.upstream]);

  const startMicroLesson = async () => {
    if (lesson.state === 'starting') return;
    const route = settings && chatRoute(settings, 'companion');
    if (!route) {
      setLesson({ state: 'no-route' });
      return;
    }
    const op = lessonOp.current ?? {
      path: '/classrooms',
      body: { requestId: requestId(), topic: microLessonTopic(node), minutes: 10, route },
    };
    lessonOp.current = op;
    setLesson({ state: 'starting' });
    try {
      const room = await writeRoom(op);
      lessonOp.current = undefined;
      rememberRoom(room.id, microLessonTopic(node));
      if (!mounted.current) return;
      if (onNavigate) onNavigate(roomPath(room.id));
      else setLesson({ state: 'idle' });
    } catch (err) {
      if (rejected(err)) lessonOp.current = undefined;
      if (mounted.current) setLesson({ state: 'error', message: err instanceof ApiError ? err.message : '尚未收到开课回执，可重试。' });
    }
  };

  const drawQuickPaper = async () => {
    if (paper.state === 'drawing') return;
    setPaper({ state: 'drawing' });
    try {
      const parsed = parseQuickPaperResponse(
        await api<unknown>(`/knowledge/graph/${encodeURIComponent(node.id)}/quick-paper`, {
          method: 'POST',
          body: { requestId: requestId() },
        }),
        '',
      );
      if (!mounted.current) return;
      if (parsed.kind === 'paper') {
        if (onNavigate) onNavigate(`/papers/${encodeURIComponent(parsed.paperId)}`);
        else setPaper({ state: 'idle' });
      } else setPaper({ state: 'empty', message: parsed.message || undefined });
    } catch (err) {
      if (!mounted.current) return;
      setPaper(
        err instanceof ApiError && err.status === 404
          ? { state: 'empty' }
          : { state: 'error', message: err instanceof Error ? err.message : '抽题暂时失败，请稍后重试。' },
      );
    }
  };

  const generateTextbook = async (mode: 'full' | 'cheatsheet') => {
    if (textbook.busy) return;
    setTextbook({ busy: mode, error: null });
    try {
      const result = await generatePersonalTextbook({ requestId: requestId(), conceptId: node.id, topic: node.title, mode });
      if (!result.href) throw new Error('教材生成回执未包含可打开的地址。');
      if (mounted.current) navigateHref(result.href, onNavigate);
    } catch (err) {
      if (mounted.current) setTextbook({ busy: null, error: describeAuthoringError(err) });
    }
  };

  const authorGapPaper = async () => {
    if (authoring.busy) return;
    setAuthoring({ ...IDLE_AUTHORING, busy: true });
    try {
      const result = await authorIqdbQuestions({
        requestId: requestId(),
        mode: 'concept_gap',
        conceptId: node.id,
        count: 2,
        issuePaper: true,
        format: authorFormat,
      });
      if (!mounted.current) return;
      const paperHref = result.paperHref || (result.paperId ? `/papers/${encodeURIComponent(result.paperId)}` : '');
      const nextHref = paperHref || (result.questions[0]?.href ?? '');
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
    } catch (err) {
      if (mounted.current) setAuthoring(prev => ({ ...prev, busy: false, error: describeAuthoringError(err) }));
    }
  };

  const statsLine =
    [
      node.counts.questions > 0 && `${node.counts.questions} 道关联题`,
      node.counts.textbooks > 0 && `${node.counts.textbooks} 个教材块`,
      node.counts.notes > 0 && `${node.counts.notes} 条笔记`,
      node.counts.notionBlocks > 0 && `${node.counts.notionBlocks} 处 Notion`,
    ]
      .filter(Boolean)
      .join(' · ') || '暂无关联材料';

  const paperReview = node.mastery.recentPaperReview;
  const provGroups = flow
    ? [
        (flow.provenance ?? []).map(e => ({
          key: e.id,
          href: e.href || undefined,
          title: e.title,
          tag: <span className="m3-chip">{e.originBadge?.trim() || '来源'}</span>,
          meta: relationLabel(e.relation) || undefined,
        })),
        flow.attempts
          .slice(0, 4)
          .map(a => ({
            key: `${a.attemptId}:${a.itemId}`,
            href: a.href,
            title: a.paperTitle,
            tag: (
              <Chip tone={a.verdict === 'correct' ? 'sage' : a.verdict === 'incorrect' ? 'amber' : 'neutral'}>
                {attemptVerdictLabel(a.verdict)}
              </Chip>
            ),
            meta: a.errorStage ? errorStageLabel(a.errorStage) : undefined,
          })),
        flow.misconceptions
          .slice(0, 3)
          .map(m => ({
            key: m.id,
            href: m.evidenceHref || undefined,
            title: m.summary,
            tag: <Chip tone="amber">错因</Chip>,
            meta: undefined,
          })),
        flow.discussions
          .slice(0, 3)
          .map(d => ({
            key: `${d.sessionId}:${d.turnId}`,
            href: d.href,
            title: d.title,
            tag: <span className="m3-chip">对话</span>,
            meta: undefined,
          })),
      ].filter(g => g.length > 0)
    : [];

  const summaryBlock = (
    <>
      <Chip tone={MASTERY_TONE[node.mastery.status]}>{masterySummary(node)}</Chip>
      {showNeighborhood && <h3 className="kg-detail-title">{node.title}</h3>}
      <p className="kg-muted">{masteryHint(node.mastery.status)}</p>
      <p className="kg-muted tnum">{statsLine}</p>
    </>
  );

  return (
    <div className="kg-detail-body">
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
            {summaryBlock}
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
        <div className="kg-stack">
          {summaryBlock}
          {upstreamPrereqs.length > 0 && (
            <NeighborColumn title="上游先修" emptyLabel="" items={upstreamPrereqs} nodeById={nodeById} onSelect={onSelectNode} />
          )}
          {confusableAndNext.length > 0 && (
            <NeighborColumn title="易混邻居与后继" emptyLabel="" items={confusableAndNext} nodeById={nodeById} onSelect={onSelectNode} />
          )}
        </div>
      )}

      <div className="kg-actions">
        <Button variant="filled" loading={lesson.state === 'starting'} onClick={() => void startMicroLesson()}>
          {lesson.state === 'starting' ? '正在开课…' : '开 10 分钟微课'}
        </Button>
        <Button variant="tonal" loading={paper.state === 'drawing'} onClick={() => void drawQuickPaper()}>
          {paper.state === 'drawing' ? '正在抽题…' : '抽题自测'}
        </Button>
        <Button
          variant="outlined"
          size="sm"
          loading={textbook.busy === 'full'}
          disabled={textbook.busy !== null}
          onClick={() => void generateTextbook('full')}
        >
          生成活教材
        </Button>
        <Button
          variant="outlined"
          size="sm"
          loading={textbook.busy === 'cheatsheet'}
          disabled={textbook.busy !== null}
          onClick={() => void generateTextbook('cheatsheet')}
        >
          速查页
        </Button>
        {onSelectQuestion && node.counts.questions > 0 && (
          <Button variant="text" size="sm" onClick={() => onSelectQuestion(node.id)}>
            查看关联题
          </Button>
        )}
        {onCiteToCompanion && (
          <Button variant="text" size="sm" onClick={() => onCiteToCompanion(node)}>
            引用到同伴
          </Button>
        )}
        {onNavigate && (
          <Button variant="text" size="sm" onClick={() => onNavigate(`/materials/records/${encodeURIComponent(node.id)}`)}>
            完整脉络
          </Button>
        )}
      </div>

      {lesson.state === 'no-route' && (
        <Banner
          tone="amber"
          action={
            onNavigate ? (
              <Button variant="text" size="sm" onClick={() => onNavigate('/me?section=models')}>
                去设置
              </Button>
            ) : undefined
          }
        >
          尚未配置教学模型，先去设置后即可开课。
        </Banner>
      )}
      {lesson.state === 'starting' && <Banner tone="info">正在为你开课；首次生成课堂通常需要一到两分钟，请勿重复点击。</Banner>}
      {lesson.state === 'error' && <Banner tone="danger">开课未完成：{lesson.message}，可直接重试。</Banner>}
      {paper.state === 'error' && <Banner tone="danger">{paper.message}，可直接重试。</Banner>}
      {textbook.busy && <Banner tone="info">正在生成个人活教材，请稍候。</Banner>}
      {textbook.error && (
        <AuthoringFeedback error={textbook.error} className="m3-banner" linkClassName="kg-detail-link" onNavigate={onNavigate} />
      )}

      {paper.state === 'empty' && (
        <SurfaceCard tone="low" pad="compact" className="kg-stack">
          <p className="kg-card-title">该知识点暂无题库题</p>
          {paper.message && <p className="kg-muted">{paper.message}</p>}
          <QuestionFormatPicker value={authorFormat} onChange={setAuthorFormat} disabled={authoring.busy} compact />
          <div className="kg-actions">
            <Button variant="filled" size="sm" loading={authoring.busy} onClick={() => void authorGapPaper()}>
              {authoring.busy ? '正在补题组卷…' : '按该概念 AI 补题并组卷'}
            </Button>
            {onCaptureMaterial && (
              <Button variant="text" size="sm" onClick={onCaptureMaterial}>
                + 交入练习
              </Button>
            )}
          </div>
          {authoring.error && (
            <AuthoringFeedback error={authoring.error} className="m3-banner" linkClassName="kg-detail-link" onNavigate={onNavigate} />
          )}
          {authoring.href && (
            <Banner
              tone="sage"
              action={
                <Button variant="tonal" size="sm" href={authoring.href} onNavigate={onNavigate}>
                  {authoring.selectionPlan ? '打开练习' : '打开首题'}
                </Button>
              }
            >
              {authoring.origin ? `${authoring.origin} · ` : ''}
              {authoring.fromPool ? '已备好新题。' : '已生成新题。'}
              {authoring.interactive ? '（含交互画板题）' : ''}
            </Banner>
          )}
          {authoring.selectionPlan && <SelectionPlanPanel source={authoring.selectionPlan} onNavigate={onNavigate} />}
        </SurfaceCard>
      )}

      <PastWorkContrastCard pairs={contrastPairs ?? []} {...(onSelectQuestion ? { onSelectQuestion } : {})} />
      <MonsterShellStripOverlay strip={shellStrip} {...(onNavigate ? { onNavigate } : {})} />

      <Disclosure variant="card" lazy summary={`独立作答掌握度依据 · ${basisDescription(node.mastery.basisRefs)}`}>
        <BasisList basisRefs={node.mastery.basisRefs} flow={flow} onNavigate={onNavigate} />
      </Disclosure>
      {paperReview && (
        <Disclosure variant="card" lazy summary={`历史纸卷核对（独立性未知 · ${paperReview.correct} 对 / ${paperReview.incorrect} 错）`}>
          <BasisList basisRefs={paperReview.basisRefs} flow={flow} onNavigate={onNavigate} />
        </Disclosure>
      )}
      {provGroups.length > 0 && (
        <Disclosure variant="card" lazy summary="来源溯源与证据记录">
          <div className="kg-stack">
            {provGroups.map((group, idx) => (
              <ul key={idx} className="kg-row-list">
                {group.map(row => (
                  <li key={row.key}>
                    <a className="kg-row-link" href={row.href}>
                      {row.tag}
                      <span className="kg-ellipsis">{row.title}</span>
                      {row.meta && <span className="kg-row-meta">{row.meta}</span>}
                    </a>
                  </li>
                ))}
              </ul>
            ))}
          </div>
        </Disclosure>
      )}
    </div>
  );
}

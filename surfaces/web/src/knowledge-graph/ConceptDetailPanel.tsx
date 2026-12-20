import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  api, ApiError, authorIqdbQuestions, describeAuthoringError, describeAuthoringOrigin,
  generatePersonalTextbook, requestId, workspaceRecordFlow,
  type AuthoringUiError, type QuestionSelectionPlan, type RecordFlowView, type Settings,
} from '../api.ts';
import { AuthoringFeedback } from '../AuthoringFeedback.tsx';
import { rememberRoom, rejected, roomPath, writeRoom, type ClassroomWrite } from '../classroom-contract.ts';
import {
  attemptVerdictLabel, CRAMMING_RISK_LABEL, errorStageLabel, INTERFERENCE_LABEL, recordKindLabel, relationLabel,
} from '../learning-labels.ts';
import { Icon } from '../icons.tsx';
import { MathLabel } from '../math-text.tsx';
import { AnswerCorrection, submissionTarget } from '../memory-overview/InlineCorrection';
import { BoardNotes } from '../textbook/BoardNotes';
import { MasteryEvidence } from '../memory-overview/MasteryEvidence';
import { chatRoute } from '../model-route.ts';
import { QuestionFormatPicker, useQuestionFormat } from '../QuestionFormatPicker.tsx';
import { SelectionPlanPanel } from '../SelectionPlanPanel.tsx';
import { ConceptEvolutionCard, resourceHref, textbookHref } from './ConceptEvolutionCard';
import { ConceptTraces } from '../ui/ProcessTraceAnchorPill';
import { handleInternalLinkClick, navigateHref } from '../shared/safe-navigation.ts';
import { isRecord, isUlid, parseQuickPaperResponse } from '../shared/safe-values.ts';
import { Banner, Button, Chip, Disclosure, SurfaceCard, type ChipTone } from '../ui';
import { HoverPreviewCard } from '../ui/DeepWorkKit.tsx';
import {
  basisDescription, masteryHint, masteryLabel, masterySummary,
  microLessonTopic, relatedEdges,
} from './layout.ts';
import { MonsterShellStripOverlay, PastWorkContrastCard, type ContrastPairView, type ShellStripView } from './MotifContrastWidgets.tsx';
import type { ConceptResource, KnowledgeGraphNode, KnowledgeGraphResponse, MasteryStatus } from './types.ts';

export const MASTERY_TONE: Readonly<Record<MasteryStatus, ChipTone>> = {
  steady: 'sage', fading: 'amber', fragile: 'danger', unknown: 'neutral',
};
const BASIS_SPECIAL: Readonly<Record<string, string>> = {
  'content.asset': '知识资产', 'content.textbookPage': '教材页', 'content.knowledgeEdge': '概念关系',
  'activity.intakeDocument': '历史纸卷', 'learner.belief': '学习认知',
  'companion.memoryAssertion': '同伴记忆', 'companion.claim': '同伴断言',
};
function BasisList({
  basisRefs, flow, onNavigate,
}: { basisRefs: readonly unknown[]; flow: RecordFlowView | null; onNavigate?: ((href: string) => void) | undefined }) {
  const seen = new Set<string>();
  const evidence = basisRefs.flatMap((raw, index) => {
    const id = isRecord(raw) && typeof raw.id === 'string' ? raw.id : '';
    const key = id ? `basis:${id}` : `basis-${index}`;
    if (seen.has(key)) return [];
    seen.add(key);
    if (!id) return [{ key, badge: '记录', label: '一次学习活动', href: null }];
    const type = isRecord(raw) && typeof raw.type === 'string' ? raw.type
      : isRecord(raw) && typeof raw.kind === 'string' ? raw.kind : undefined;
    const label = (type && (BASIS_SPECIAL[type] ?? recordKindLabel(type.split('.').at(-1)))) || '学习记录';
    const match = flow?.provenance?.find(p => p.id === id) ?? flow?.derived?.find(p => p.id === id);
    return [{
      key, badge: match?.originBadge?.trim() || label, label: match?.title ?? label,
      href: isUlid(id) ? `/materials/records/${encodeURIComponent(id)}` : null,
    }];
  });
  if (!evidence.length) return <p className="kg-muted">还没有学习记录。</p>;
  return (
    <ul className="kg-row-list">
      {evidence.map(item => {
        const inner = (
          <>
            <span className="m3-chip">{item.badge}</span>
            <span className="kg-ellipsis"><MathLabel text={item.label} /></span>
          </>
        );
        return (
          <li key={item.key}>
            {item.href && onNavigate
              ? <button type="button" className="kg-row-link" onClick={() => onNavigate(item.href!)}>{inner}</button>
              : item.href ? <a className="kg-row-link" href={item.href}>{inner}</a>
                : <span className="kg-row-link kg-row-link--static">{inner}</span>}
          </li>
        );
      })}
    </ul>
  );
}

const resources = [
  { key: 'textbooks', label: '关联活教材', icon: 'book' },
  { key: 'questions', label: '关联题目', icon: 'practice' },
  { key: 'sources', label: '原件与笔记', icon: 'document' },
  { key: 'mistakes', label: '错题', icon: 'history' },
] as const;

function resourceMeta(key: typeof resources[number]['key'], item: ConceptResource) {
  if (key === 'mistakes') return '曾答错';
  if (key === 'textbooks') return '教材页';
  if (key === 'questions') return item.paperId ? '试卷' : '题库';
  if (item.factType === 'activity.organizerNote') return '笔记';
  return ['capture.source', 'activity.intakeDocument', 'activity.textMaterial'].includes(item.factType ?? '') ? '原件' : '记录';
}

function ResourceGroups({ node, onNavigate, onChange }: {
  onChange: (() => void) | undefined;
  node: KnowledgeGraphNode; onNavigate: ((href: string) => void) | undefined;
}) {
  const groups = resources.filter(({ key }) => node[key].length);
  if (!groups.length) return <p className="kg-muted">这个概念暂时还没有关联材料。</p>;
  return (
    <div className="kg-resources">
      {groups.map(({ key, label, icon }) => (
        <section key={key} aria-label={label} className="kg-resource-group">
          <h4 className="kg-card-title">
            <Icon name={icon} />{label}<span className="kg-count">{node[key].length}</span>
          </h4>
          <ul className="kg-row-list">
            {node[key].map(item => {
              const href = key === 'textbooks' ? textbookHref(item) : resourceHref(item);
              return (
                <li key={item.id}>
                  <a className="kg-row-link" href={href} onClick={e => handleInternalLinkClick(e, href, onNavigate)}>
                    <span className="kg-resource-title"><MathLabel text={item.title} /></span>
                    <span className="kg-row-meta" data-mistake={key === 'mistakes' || undefined}>{resourceMeta(key, item)}</span>
                    <Icon name="chevron" />
                  </a>
                  {key === 'mistakes' && (
                    <AnswerCorrection conceptId={node.id} targetSubmissionId={item.targetSubmissionId} onChange={onChange} />
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

type AuthoringState = {
  busy: boolean; error: AuthoringUiError | null; href: string; origin: string | null;
  fromPool: boolean; interactive: boolean; selectionPlan: QuestionSelectionPlan | null;
};
const IDLE_AUTHORING: AuthoringState = {
  busy: false, error: null, href: '', origin: null, fromPool: false, interactive: false, selectionPlan: null,
};

export function ConceptDetailPanel({
  node, nodes, edges, pending, showTitle, onSelectNode, settings,
  onIdeaSaved, onNavigate, onCaptureMaterial, onSelectQuestion, onCiteToCompanion, contrastPairs, shellStrip,
}: {
  node: KnowledgeGraphNode; nodes: readonly KnowledgeGraphNode[]; edges: KnowledgeGraphResponse['edges'];
  pending: KnowledgeGraphResponse['pendingProposals']; showTitle: boolean; onSelectNode: (id: string) => void;
  onIdeaSaved?: () => void;
  settings?: Settings | null | undefined; onNavigate?: ((href: string) => void) | undefined;
  onCaptureMaterial?: (() => void) | undefined; onSelectQuestion?: ((questionId: string) => void) | undefined;
  onCiteToCompanion?: ((node: KnowledgeGraphNode, context?: 'homed') => void) | undefined;
  contrastPairs?: readonly ContrastPairView[]; shellStrip?: ShellStripView | null;
}) {
  const relations = useMemo(() => relatedEdges(node.id, nodes, edges, pending), [node.id, nodes, edges, pending]);
  const [expandedConcept, setExpandedConcept] = useState<string>();
  const expanded = expandedConcept === node.id;
  const interference = node.mastery.status !== 'unknown' && node.mastery.interferenceKind;
  const [lesson, setLesson] = useState<{ state: 'idle' | 'starting' | 'no-route' } | { state: 'error'; message: string }>({
    state: 'idle',
  });
  const [paper, setPaper] = useState<
    { state: 'idle' | 'drawing' } | { state: 'empty'; message?: string | undefined } | { state: 'error'; message: string }
  >({ state: 'idle' });
  const [textbook, setTextbook] = useState<{ busy: 'full' | 'cheatsheet' | null; error: AuthoringUiError | null }>({
    busy: null, error: null,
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
      res => { if (!ctrl.signal.aborted) setFlow(res); },
      () => { if (!ctrl.signal.aborted) setFlow(null); },
    );
    return () => {
      mounted.current = false;
      ctrl.abort();
    };
  }, [node.id]);

  const startMicroLesson = async () => {
    if (lesson.state === 'starting') return;
    const route = settings && chatRoute(settings, 'companion');
    if (!route) return setLesson({ state: 'no-route' });
    const op = lessonOp.current ?? {
      path: '/classrooms', body: { requestId: requestId(), topic: microLessonTopic(node), minutes: 10, route },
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
          method: 'POST', body: { requestId: requestId() },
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
        requestId: requestId(), mode: 'concept_gap', conceptId: node.id, count: 2, issuePaper: true, format: authorFormat,
      });
      if (!mounted.current) return;
      const paperHref = result.paperHref || (result.paperId ? `/papers/${encodeURIComponent(result.paperId)}` : '');
      const nextHref = paperHref || (result.questions[0]?.href ?? '');
      if (!result.selectionPlan && paperHref) return navigateHref(paperHref, onNavigate);
      if (!nextHref) throw new Error('出题回执未包含可打开的题目或试卷。');
      setAuthoring({
        busy: false, error: null, href: nextHref, origin: describeAuthoringOrigin(result),
        fromPool: result.source === 'variant_pool', interactive: result.questions.some(q => q.format === 'interactive'),
        selectionPlan: result.selectionPlan ?? null,
      });
    } catch (err) {
      if (mounted.current) setAuthoring(prev => ({ ...prev, busy: false, error: describeAuthoringError(err) }));
    }
  };

  const fragments = node.recentHomedFragments?.items;
  const paperReview = node.mastery.recentPaperReview;
  const provGroups: {
    key: string; href: string | undefined; title: string; tag: ReactNode; meta: ReactNode; correction?: ReactNode;
  }[][] = flow
    ? [
        (flow.provenance ?? []).map(e => ({
          key: e.id, href: e.href || undefined, title: e.title,
          tag: <span className="m3-chip">{e.originBadge?.trim() || '来源'}</span>, meta: relationLabel(e.relation) || undefined,
        })),
        flow.attempts.slice(0, 4).map(a => ({
          key: `${a.attemptId}:${a.itemId}`, href: a.href, title: a.paperTitle,
          tag: (
            <Chip tone={a.verdict === 'correct' ? 'sage' : a.verdict === 'incorrect' ? 'amber' : 'neutral'}>
              {attemptVerdictLabel(a.verdict)}
            </Chip>
          ),
          meta: errorStageLabel(a.errorStage) ?? undefined,
          correction: ['incorrect', 'partial', 'wrong'].includes(a.verdict) && (
            <AnswerCorrection conceptId={node.id} targetSubmissionId={submissionTarget(a.attemptId, a.itemId)} onChange={onIdeaSaved} />
          ),
        })),
        flow.misconceptions.slice(0, 3).map(m => ({
          key: m.id, href: m.evidenceHref || undefined, title: m.summary, tag: <Chip tone="amber">错因</Chip>, meta: undefined,
        })),
        flow.discussions.slice(0, 3).map(d => ({
          key: `${d.sessionId}:${d.turnId}`, href: d.href, title: d.title, tag: <span className="m3-chip">对话</span>, meta: undefined,
        })),
      ].filter(g => g.length > 0)
    : [];

  const renderAuthoringError = (err: AuthoringUiError | null) =>
    err && <AuthoringFeedback error={err} className="m3-banner" linkClassName="kg-detail-link" onNavigate={onNavigate} />;

  return (
    <div className="kg-detail-body">
      {showTitle && <h3 className="kg-detail-title"><MathLabel text={node.title} /></h3>}
      <div className="kg-actions">
        <Chip tone={MASTERY_TONE[node.mastery.status]} selected={expanded}
          onClick={() => setExpandedConcept(expanded ? undefined : node.id)}>{masterySummary(node)}</Chip>
        <span className="kg-muted">{masteryHint(node.mastery.status)}</span>
        {node.mastery.status !== 'unknown' && node.mastery.crammingRisk === true && (
          <span className="kg-muted" data-cramming-risk="true">{CRAMMING_RISK_LABEL}</span>
        )}
        {interference && <span className="kg-muted" data-interference-kind={interference}>{INTERFERENCE_LABEL[interference]}</span>}
      </div>
      {expanded && (
        <MasteryEvidence key={node.id} conceptId={node.id} onChange={onIdeaSaved} onNavigate={onNavigate}
          basis={node.mastery.independentCount ? `独立作答过 ${node.mastery.independentCount} 次` : undefined} />
      )}
      {node.evolution?.mode === 'compressed' && (
        <ConceptEvolutionCard card={node.evolution} onNavigate={onNavigate} onSaved={onIdeaSaved} />
      )}
      <BoardNotes key={node.id} id={node.id} mode="concept" />
      <div className="kg-hop-stage">
        {Object.entries(relations).map(([label, items]) => items.length > 0 && (
          <section key={label} aria-label={label} className="kg-hop-col">
            <h4 className="kg-hop-heading">{label}</h4>
            <ul className="kg-hop-list">
              {items.map(({ node: target, pending }) => (
                <li key={target.id}>
                  <button type="button" className="kg-hop-node" data-confusable={label === '易混对比' || undefined}
                    onClick={() => onSelectNode(target.id)}>
                    <HoverPreviewCard kind="concept" id={target.id}>
                      <span className="kg-hop-node-title"><MathLabel text={target.title} /></span>
                    </HoverPreviewCard>
                    <span className="kg-hop-node-meta">{pending && '待核对 · '}{masteryLabel(target.mastery.status)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>

      <div className="kg-actions kg-study-actions" role="group" aria-label="学习操作">
        <Button variant="filled" loading={lesson.state === 'starting'} onClick={() => void startMicroLesson()}>
          {lesson.state === 'starting' ? '正在开课…' : '开 10 分钟微课'}
        </Button>
        <Button variant="tonal" loading={paper.state === 'drawing'} onClick={() => void drawQuickPaper()}>
          {paper.state === 'drawing' ? '正在抽题…' : '抽题自测'}
        </Button>
        {node.textbooks[0]
          ? <Button variant="tonal" href={textbookHref(node.textbooks[0])} onNavigate={onNavigate}>开活教材</Button>
          : <Button variant="tonal" loading={textbook.busy === 'full'} disabled={!!textbook.busy}
              onClick={() => void generateTextbook('full')}>生成活教材</Button>}
        <Disclosure variant="inline" summary="更多操作" className="kg-more">
          <div className="kg-actions">
            <Button variant="text" size="sm" loading={textbook.busy === 'cheatsheet'} disabled={!!textbook.busy}
              onClick={() => void generateTextbook('cheatsheet')}>速查页</Button>
            {onCiteToCompanion && <Button variant="text" size="sm" onClick={() => onCiteToCompanion(node)}>问同伴</Button>}
            {onNavigate && (
              <Button variant="text" size="sm" onClick={() => onNavigate(`/materials/records/${encodeURIComponent(node.id)}`)}>
                完整脉络
              </Button>
            )}
          </div>
        </Disclosure>
      </div>

      {lesson.state === 'no-route' && (
        <Banner
          tone="amber"
          action={onNavigate ? <Button variant="text" size="sm" onClick={() => onNavigate('/me?section=models')}>去设置</Button> : undefined}
        >尚未配置教学模型，先去设置后即可开课。</Banner>
      )}
      {lesson.state === 'starting' && <Banner tone="info">正在为你开课；首次生成课堂通常需要一到两分钟，请勿重复点击。</Banner>}
      {lesson.state === 'error' && <Banner tone="danger">开课未完成：{lesson.message}，可直接重试。</Banner>}
      {paper.state === 'error' && <Banner tone="danger">{paper.message}，可直接重试。</Banner>}
      {textbook.busy && <Banner tone="info">正在生成个人活教材，请稍候。</Banner>}
      {renderAuthoringError(textbook.error)}

      {paper.state === 'empty' && (
        <SurfaceCard tone="low" pad="compact" className="kg-stack">
          <p className="kg-card-title">该知识点暂无题库题</p>
          {paper.message && <p className="kg-muted">{paper.message}</p>}
          <QuestionFormatPicker value={authorFormat} onChange={setAuthorFormat} disabled={authoring.busy} compact />
          <div className="kg-actions">
            <Button variant="filled" size="sm" loading={authoring.busy} onClick={() => void authorGapPaper()}>
              {authoring.busy ? '正在补题组卷…' : '按该概念 AI 补题并组卷'}
            </Button>
            {onCaptureMaterial && <Button variant="text" size="sm" onClick={onCaptureMaterial}>+ 交入练习</Button>}
          </div>
          {renderAuthoringError(authoring.error)}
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

      {node.evolution?.mode !== 'compressed' && (
        <ResourceGroups node={node} onNavigate={onNavigate} onChange={onIdeaSaved} />
      )}
      {fragments && fragments.length >= 2 && (
        <Disclosure variant="card" lazy summary={`近三天新交入的 ${fragments.length} 处碎片（已归巢）`}>
          <ol className="kg-row-list">
            {fragments.map(item => (
              <li key={item.id}>
                <a className="kg-row-link" href={item.href} onClick={e => handleInternalLinkClick(e, item.href, onNavigate)}>
                  <span className="kg-resource-title"><MathLabel text={item.title} /></span>
                  <span className="kg-row-meta">
                    {item.kind} · <time dateTime={item.capturedAt}>{new Date(item.capturedAt).toLocaleString('zh-CN')}</time>
                  </span>
                  <Icon name="chevron" />
                </a>
                {item.excerpt && <p className="kg-muted">{item.excerpt}</p>}
              </li>
            ))}
          </ol>
          {node.textbooks.length > 0 && <p className="kg-muted">会用这些碎片新编一章，原有教材保留。</p>}
          <div className="kg-actions">
            <Button variant="text" size="sm" onClick={() => {
              if (onCiteToCompanion) return onCiteToCompanion(node, 'homed');
              const query = new URLSearchParams({ about: node.id, material: fragments[0]!.id });
              for (const item of fragments.slice(1)) query.append('material', item.id);
              navigateHref('/companion?' + query, onNavigate);
            }}>让同伴串讲</Button>
            <Button variant="tonal" size="sm" disabled={!!textbook.busy} loading={textbook.busy === 'full'}
              onClick={() => void generateTextbook('full')}>{textbook.busy ? '正在编写…' : '并入活教材'}</Button>
          </div>
        </Disclosure>
      )}
      <ConceptTraces id={node.id} />
      <PastWorkContrastCard pairs={contrastPairs ?? []} {...(onSelectQuestion ? { onSelectQuestion } : {})} />
      <MonsterShellStripOverlay strip={shellStrip} {...(onNavigate ? { onNavigate } : {})} />

      <Disclosure variant="card" lazy summary={basisDescription(node.mastery.basisRefs)}>
        <BasisList basisRefs={node.mastery.basisRefs} flow={flow} onNavigate={onNavigate} />
      </Disclosure>
      {paperReview && (
        <Disclosure variant="card" lazy summary={`历史纸卷核对（独立性未知 · ${paperReview.correct} 对 / ${paperReview.incorrect} 错）`}>
          <BasisList basisRefs={paperReview.basisRefs} flow={flow} onNavigate={onNavigate} />
        </Disclosure>
      )}
      {provGroups.length > 0 && (
        <Disclosure variant="card" lazy summary="相关来源">
          <div className="kg-stack">
            {provGroups.map((group, idx) => (
              <ul key={idx} className="kg-row-list">
                {group.map(row => (
                  <li key={row.key}>
                    <a className="kg-row-link" href={row.href}>
                      {row.tag}
                      <span className="kg-ellipsis"><MathLabel text={row.title} /></span>
                      {row.meta && <span className="kg-row-meta">{row.meta}</span>}
                    </a>
                    {row.correction}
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

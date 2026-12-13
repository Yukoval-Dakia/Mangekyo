import { ConceptTraces } from '../ui/ProcessTraceAnchorPill';
import { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import {
  api, cancelDurableJob, describeAuthoringError, generatePersonalTextbook, issueGraphQuickPaper, requestId,
  type AuthoringUiError, type DurableJobRecord, type Settings,
} from '../api';
import { rememberRoom, roomPath, writeRoom } from '../classroom-contract';
import { Icon } from '../icons';
import { microLessonTopic } from '../knowledge-graph/layout';
import { normalizeKnowledgeGraphResponse } from '../knowledge-graph/normalize';
import type { KnowledgeGraphNode } from '../knowledge-graph/types';
import { chatRoute } from '../model-route';
import { navigateHref } from '../shared/safe-navigation';
import { isRecord, parseQuickPaperResponse } from '../shared/safe-values';
import { openDeskLens } from '../shell/desk-lens-events';
import { link as textbookLink } from '../textbook/contract';
import {
  Banner, Button, Chip, DurableJobProgressBar, EmptyState, LoadingIndicator, SurfaceCard, type ChipTone,
} from '../ui';
import type { Material } from '../workspace';
import { normalizeArchetypeFolding } from './archetype-adapter';
import type { RawMistakeEntry, RawQuestionCatalogResponse } from './types';

export type ConceptBundleMasteryState = 'observed' | 'inferred' | 'fragile';
export type ConceptBundleFilter = 'all' | 'fragile' | 'has_textbook' | 'has_mistakes';

export type BundleTextbookInput = Readonly<{
  id: string; title: string; subject?: string | undefined; conceptIds?: readonly string[] | undefined;
  exerciseCount?: number | undefined; updatedAt?: string | undefined;
}>;
export type BundleQuestionInput = Readonly<{
  id: string; title: string; prompt?: string | undefined; mastery?: string | undefined;
  conceptIds?: readonly string[] | undefined; archetypeTitle?: string | undefined; sourceLabel?: string | undefined;
}>;
export type BundleReviewInput = Readonly<{
  paperId: string; questionId: string; title: string; prompt?: string | undefined;
  conceptIds?: readonly string[] | undefined; explanation?: string | null | undefined;
}>;
export type ConceptBundleInput = Readonly<{
  nodes: readonly KnowledgeGraphNode[]; textbooks: readonly BundleTextbookInput[];
  questions: readonly BundleQuestionInput[]; reviewItems: readonly BundleReviewInput[];
}>;
export type ConceptBundle = Readonly<{
  id: string; title: string; node: KnowledgeGraphNode; masteryState: ConceptBundleMasteryState; masteryLabel: string;
  textbooks: readonly BundleTextbookInput[]; textbookCount: number; questions: readonly BundleQuestionInput[];
  questionCount: number; archetypeTitles: readonly string[]; reviewItems: readonly BundleReviewInput[];
  mistakeCount: number; originalsAndNotesCount: number;
}>;
export type ConceptBundleViewProps = Readonly<{
  materials?: readonly Material[]; settings?: Settings | undefined; initialData?: ConceptBundleInput | undefined;
  onNavigate?: ((href: string) => void) | undefined; onCaptureMaterial?: (() => void) | undefined;
}>;

const MASTERY_ORDER: Readonly<Record<ConceptBundleMasteryState, number>> = { fragile: 0, inferred: 1, observed: 2 };
const MASTERY_UI: Readonly<Record<ConceptBundleMasteryState, { readonly label: string; readonly tone: ChipTone }>> = {
  observed: { label: '已实证', tone: 'sage' }, inferred: { label: '待核对', tone: 'info' }, fragile: { label: '薄弱待修', tone: 'danger' },
};
const ZH_COLLATOR = new Intl.Collator('zh-Hans-CN');
const FILTER_CHIPS: readonly { readonly id: ConceptBundleFilter; readonly label: string }[] = [
  { id: 'all', label: '全部概念' }, { id: 'fragile', label: '薄弱待修' },
  { id: 'has_textbook', label: '已有活教材' }, { id: 'has_mistakes', label: '含错题' },
];
const textbookHref = (id: string) => '/textbooks/page' + textbookLink({ id });
const readConceptParam = () => new URLSearchParams(typeof location !== 'undefined' ? location.search : '').get('concept');

function classifyMasteryState(node: KnowledgeGraphNode): ConceptBundleMasteryState {
  if (node.mastery.status === 'fragile' || node.mastery.status === 'fading') return 'fragile';
  return node.mastery.status === 'steady' && node.mastery.independentCount > 0 ? 'observed' : 'inferred';
}

function matchesTitle(conceptTitle: string, fields: readonly (string | null | undefined)[]): boolean {
  const needle = conceptTitle.trim().toLowerCase();
  if (needle.length < 2) return false;
  return fields.some(raw => {
    const hay = raw?.trim().toLowerCase();
    return Boolean(hay && (hay.includes(needle) || (hay.length >= 2 && needle.includes(hay))));
  });
}

const collectBasisIds = (refs: readonly unknown[]) =>
  new Set(refs.flatMap(ref => (isRecord(ref) && typeof ref.id === 'string' && ref.id ? [ref.id] : [])));

export function buildConceptBundles({ nodes, textbooks, questions, reviewItems }: ConceptBundleInput): ConceptBundle[] {
  return nodes
    .map(node => {
      const basisIds = collectBasisIds(node.mastery.basisRefs);
      const linkedTextbooks = textbooks.filter(
        tb => tb.conceptIds?.includes(node.id) || basisIds.has(tb.id) || matchesTitle(node.title, [tb.title]),
      );
      const linkedQuestions = questions.filter(
        q => q.conceptIds?.includes(node.id) || basisIds.has(q.id) || matchesTitle(node.title, [q.title, q.archetypeTitle, q.prompt]),
      );
      const linkedQids = new Set(linkedQuestions.map(q => q.id));
      const linkedReviews = reviewItems.filter(
        r => r.conceptIds?.includes(node.id) || linkedQids.has(r.questionId) || matchesTitle(node.title, [r.title, r.prompt]),
      );
      const archetypeTitles = [...new Set(linkedQuestions.map(q => q.archetypeTitle?.trim()).filter((v): v is string => Boolean(v)))];
      const masteryState = classifyMasteryState(node);
      return {
        id: node.id, title: node.title, node, masteryState, masteryLabel: MASTERY_UI[masteryState].label,
        textbooks: linkedTextbooks, textbookCount: Math.max(linkedTextbooks.length, node.counts.textbooks),
        questions: linkedQuestions, questionCount: Math.max(linkedQuestions.length, node.counts.questions),
        archetypeTitles, reviewItems: linkedReviews,
        mistakeCount: Math.max(linkedReviews.length, node.mastery.recentPaperReview?.incorrect ?? 0),
        originalsAndNotesCount: node.counts.notes + node.counts.notionBlocks,
      } satisfies ConceptBundle;
    })
    .sort((a, b) =>
      MASTERY_ORDER[a.masteryState] - MASTERY_ORDER[b.masteryState]
      || b.mistakeCount - a.mistakeCount
      || ZH_COLLATOR.compare(a.title, b.title),
    );
}

export function filterConceptBundles(
  bundles: readonly ConceptBundle[], filter: ConceptBundleFilter, query: string,
): ConceptBundle[] {
  const q = query.trim().toLowerCase();
  return bundles.filter(b => {
    if (filter === 'fragile' && b.masteryState !== 'fragile') return false;
    if (filter === 'has_textbook' && b.textbookCount <= 0) return false;
    if (filter === 'has_mistakes' && b.mistakeCount <= 0) return false;
    if (!q) return true;
    const fields = [
      b.title, ...b.textbooks.flatMap(tb => [tb.title, tb.subject]),
      ...b.archetypeTitles, ...b.questions.map(i => i.title), ...b.reviewItems.map(i => i.title),
    ];
    return fields.some(f => f && f.toLowerCase().includes(q));
  });
}

function mapCatalogQuestions(catalog?: RawQuestionCatalogResponse): BundleQuestionInput[] {
  if (!catalog) return [];
  const archetypeByQid = new Map<string, string>();
  for (const c of normalizeArchetypeFolding(catalog.archetypeFolding).clusters) {
    for (const m of c.members) archetypeByQid.set(m.id, c.title);
  }
  return (catalog.questions ?? []).map(q => ({
    id: q.id, title: q.title, prompt: q.prompt, mastery: q.mastery,
    archetypeTitle: archetypeByQid.get(q.id), sourceLabel: q.sourceLabel,
  }));
}

export function ConceptBundleView({
  materials = [], settings, initialData, onNavigate, onCaptureMaterial,
}: ConceptBundleViewProps) {
  const [data, setData] = useState<ConceptBundleInput | null>(initialData ?? null);
  const [loading, setLoading] = useState(!initialData);
  const [filter, setFilter] = useState<ConceptBundleFilter>('all');
  const [searchText, setSearchText] = useState('');
  const deferredSearch = useDeferredValue(searchText);
  const [selectedId, setSelectedId] = useState<string | null>(readConceptParam);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{
    readonly tone: 'sage' | 'danger'; readonly message: string;
    readonly actionHref?: string; readonly actionLabel?: string;
  } | null>(null);
  const [tbJob, setTbJob] = useState<{ readonly topic: string; readonly job: DurableJobRecord } | null>(null);

  useEffect(() => {
    const sync = () => { const id = readConceptParam(); if (id) setSelectedId(id); };
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  useEffect(() => {
    if (initialData) return;
    const ctrl = new AbortController();
    const opts = { signal: ctrl.signal, cache: 'no-store' as const };
    Promise.allSettled([
      api<unknown>('/knowledge/graph', opts),
      api<{ pages?: BundleTextbookInput[] }>('/textbooks?shelf=1', opts),
      api<RawQuestionCatalogResponse>('/iqdb/questions', opts),
      api<RawMistakeEntry[]>('/review', opts),
    ]).then(([graphRes, tbRes, qRes, revRes]) => {
      if (ctrl.signal.aborted) return;
      setData({
        nodes: graphRes.status === 'fulfilled' ? normalizeKnowledgeGraphResponse(graphRes.value).nodes : [],
        textbooks: tbRes.status === 'fulfilled' && Array.isArray(tbRes.value?.pages) ? tbRes.value.pages : [],
        questions: qRes.status === 'fulfilled' ? mapCatalogQuestions(qRes.value) : [],
        reviewItems: revRes.status === 'fulfilled' && Array.isArray(revRes.value) ? revRes.value : [],
      });
      setLoading(false);
    });
    return () => ctrl.abort();
  }, [initialData]);

  const bundles = useMemo(() => (data ? buildConceptBundles(data) : []), [data]);
  const visible = useMemo(() => filterConceptBundles(bundles, filter, deferredSearch), [bundles, filter, deferredSearch]);
  const counts = useMemo(() => ({
    all: bundles.length, fragile: bundles.filter(b => b.masteryState === 'fragile').length,
    has_textbook: bundles.filter(b => b.textbookCount > 0).length, has_mistakes: bundles.filter(b => b.mistakeCount > 0).length,
  }), [bundles]);
  const selected = useMemo(() => visible.find(b => b.id === selectedId) ?? visible[0] ?? null, [selectedId, visible]);
  const navigateTo = useCallback((href: string) => navigateHref(href, onNavigate), [onNavigate]);

  const runBundleAction = async (key: string, fn: () => Promise<void>, onError: (err: unknown) => void) => {
    setBusyKey(key);
    setNotice(null);
    try { await fn(); } catch (err) { onError(err); } finally { setBusyKey(null); }
  };
  const openTextbook = (bundle: ConceptBundle) => {
    if (bundle.textbooks[0]) return navigateTo(textbookHref(bundle.textbooks[0].id));
    if (busyKey) return;
    void runBundleAction(`tb:${bundle.id}`, async () => {
      try {
        const res = await generatePersonalTextbook(
          { requestId: requestId(), conceptId: bundle.id, topic: bundle.title, mode: 'full' },
          {
            onJob: job => setTbJob({ topic: bundle.title, job }),
            onEvent: ev => {
              if (ev.event === 'stage' && isRecord(ev.data) && typeof ev.data.stage === 'string') {
                const nextStage = ev.data.stage;
                setTbJob(prev => (prev ? { ...prev, job: { ...prev.job, stage: nextStage } } : prev));
              }
            },
          },
        );
        setTbJob(null);
        if (res.href) navigateTo(res.href);
      } catch (err) {
        setTbJob(null);
        throw err;
      }
    }, err => {
      const info: AuthoringUiError = describeAuthoringError(err);
      setNotice({
        tone: 'danger', message: `「${bundle.title}」活教材生成失败：${info.message}`,
        ...(info.actionHref && info.actionLabel ? { actionHref: info.actionHref, actionLabel: info.actionLabel } : {}),
      });
    });
  };
  const drawPractice = (bundle: ConceptBundle) => void runBundleAction(`pq:${bundle.id}`, async () => {
    const res = parseQuickPaperResponse(await issueGraphQuickPaper(bundle.id, requestId()), '');
    if (res.kind === 'paper') navigateTo(`/papers/${encodeURIComponent(res.paperId)}`);
    else setNotice({ tone: 'sage', message: res.message || `「${bundle.title}」暂无可直接抽出的巩固题，已可在题与卷区补题。` });
  }, () => navigateTo('/materials?tab=papers'));
  const startMicroLesson = (bundle: ConceptBundle) => {
    const route = settings && chatRoute(settings, 'companion');
    const topic = microLessonTopic(bundle.node);
    if (!route) return navigateTo(`/classroom?topic=${encodeURIComponent(topic)}`);
    void runBundleAction(`ml:${bundle.id}`, async () => {
      const room = await writeRoom({ path: '/classrooms', body: { requestId: requestId(), topic, minutes: 10, route } });
      rememberRoom(room.id, topic);
      navigateTo(roomPath(room.id));
    }, () => setNotice({ tone: 'danger', message: `暂时未能开启「${bundle.title}」的 10 分钟微课，请稍后重试。` }));
  };
  const citeToLens = (bundle: ConceptBundle) => {
    const firstMistake = bundle.reviewItems[0];
    openDeskLens('backtrace', {
      title: bundle.title, conceptId: bundle.id, conceptTitle: bundle.title,
      summary: `${bundle.masteryLabel} · 活教材 ${bundle.textbookCount} · 题 ${bundle.questionCount} · 错题 ${bundle.mistakeCount}`,
      ...(firstMistake ? { paperId: firstMistake.paperId, mistakeSummary: firstMistake.prompt || firstMistake.title } : {}),
    });
    setNotice({ tone: 'sage', message: `已将「${bundle.title}」推送至桌面透镜。` });
  };

  if (loading) {
    return (
      <SurfaceCard tone="low" pad="comfortable" aria-busy="true">
        <LoadingIndicator label="正在按概念打包活教材、母题与错题…" />
      </SurfaceCard>
    );
  }
  if (!bundles.length) {
    return (
      <>
        <ConceptTraces />
        <EmptyState title="概念包正在等待第一份材料" description={
          materials.length
            ? `已保存 ${materials.length} 份原件；完成一次练习或整理图谱后，这里会按概念自动聚合成扁平卡片。`
            : '交入讲义、试卷或笔记后，每个概念的活教材、母题与错题会收束到一张卡片里。'
        } action={onCaptureMaterial ? (
          <Button variant="tonal" size="sm" icon={<Icon name="plus" />} onClick={onCaptureMaterial}>交入材料</Button>
        ) : undefined} />
      </>
    );
  }

  const cardActions: readonly [string, 'tonal' | 'outlined', (b: ConceptBundle) => string, (b: ConceptBundle) => void][] = [
    ['tb', 'tonal', b => (b.textbooks.length > 0 ? '开活教材' : '生成活教材'), openTextbook],
    ['pq', 'outlined', () => '抽题巩固', drawPractice],
    ['ml', 'outlined', () => '开 10 分钟微课', startMicroLesson],
  ];

  return (
    <section className="cb-root" aria-label="概念打包视图">
      <ConceptTraces />
      <div className="mv2-bank-toolbar">
        <div className="cb-filter-row" role="group" aria-label="概念筛选">
          {FILTER_CHIPS.map(chip => (
            <Chip key={chip.id} selected={filter === chip.id}
              tone={filter === chip.id ? (chip.id === 'fragile' || chip.id === 'has_mistakes' ? 'danger' : 'sage') : 'neutral'}
              onClick={() => setFilter(chip.id)}>{chip.label} ({counts[chip.id]})</Chip>
          ))}
        </div>
        <label className="mv2-search">
          <Icon name="search" />
          <input type="search" aria-label="搜索概念、活教材或母题" value={searchText}
            onChange={e => setSearchText(e.target.value)} placeholder="搜索概念、活教材或母题…" />
          {searchText && (
            <button type="button" className="mv2-search-clear" aria-label="清除搜索" onClick={() => setSearchText('')}>
              <Icon name="close" />
            </button>
          )}
        </label>
      </div>
      {tbJob && (
        <DurableJobProgressBar
          job={tbJob.job}
          label={`正在为「${tbJob.topic}」起草活教材…`}
          stageLabels={{ connect: '正在整理学情依据…', thinking: '正在撰写活教材与互动实验…', writing: '正在保存教材章节…' }}
          onCancel={() => {
            const id = tbJob.job.id;
            setTbJob(null);
            void cancelDurableJob(id).catch(() => undefined);
          }}
        />
      )}
      {notice && (
        <Banner
          tone={notice.tone}
          onDismiss={() => setNotice(null)}
          action={notice.actionHref && notice.actionLabel ? (
            <Button variant="tonal" size="sm" onClick={() => navigateTo(notice.actionHref!)}>{notice.actionLabel}</Button>
          ) : undefined}
        >
          {notice.message}
        </Banner>
      )}
      {!visible.length ? (
        <EmptyState compact title="当前筛选下没有匹配的概念包" description="试试切换筛选条件或清空搜索关键词。" />
      ) : (
        <div className="cb-master-detail">
          <div className="cb-grid" role="list" aria-label="概念包列表">
            {visible.map(bundle => {
              const isSelected = selected?.id === bundle.id;
              return (
                <SurfaceCard key={bundle.id} as="article" tone={isSelected ? 'lowest' : 'low'} pad="compact"
                  className={`cb-card${isSelected ? ' is-selected' : ''}`} role="listitem" onClick={() => setSelectedId(bundle.id)}>
                  <div className="cb-card-head">
                    <h3>{bundle.title}</h3>
                    <Chip tone={MASTERY_UI[bundle.masteryState].tone}>{bundle.masteryLabel}</Chip>
                  </div>
                  <div className="cb-stats">
                    <span>活教材 {bundle.textbookCount}</span>
                    <span>母题/题 {bundle.archetypeTitles.length || bundle.questionCount}</span>
                    <span className={bundle.mistakeCount > 0 ? 'cb-stat-warn' : ''}>错题 {bundle.mistakeCount}</span>
                    <span>原件/笔记 {bundle.originalsAndNotesCount}</span>
                  </div>
                  <div className="mv2-item-actions" onClick={e => e.stopPropagation()}>
                    {cardActions.map(([prefix, variant, labelOf, fn]) => (
                      <Button key={prefix} variant={variant} size="sm" loading={busyKey === `${prefix}:${bundle.id}`}
                        onClick={() => fn(bundle)}>{labelOf(bundle)}</Button>
                    ))}
                    <Button variant="text" size="sm" onClick={() => citeToLens(bundle)}>引用到同伴</Button>
                  </div>
                </SurfaceCard>
              );
            })}
          </div>
          {selected && (
            <SurfaceCard as="aside" tone="lowest" pad="comfortable" className="cb-preview" aria-label="概念包详情预览">
              <div className="cb-card-head">
                <h2>{selected.title}</h2>
                <Chip tone={MASTERY_UI[selected.masteryState].tone}>{selected.masteryLabel}</Chip>
              </div>
              <ConceptTraces key={selected.id} id={selected.id} />
              <div className="cb-preview-section">
                <h4>关联活教材（{selected.textbookCount}）</h4>
                {selected.textbooks.length ? (
                  <ul className="cb-mini-list">
                    {selected.textbooks.map(tb => {
                      const href = textbookHref(tb.id);
                      return (
                        <li key={tb.id}>
                          <a href={href} onClick={e => { e.preventDefault(); navigateTo(href); }}>{tb.title}</a>
                        </li>
                      );
                    })}
                  </ul>
                ) : <p className="cb-muted">尚未生成关联活教材，可点「开活教材」自动起草。</p>}
              </div>
              <div className="cb-preview-section">
                <h4>母题簇与错题（错题 {selected.mistakeCount}）</h4>
                {selected.archetypeTitles.length > 0 && (
                  <div className="mv2-chip-row">
                    {selected.archetypeTitles.slice(0, 4).map(t => <Chip key={t} tone="info">{t}</Chip>)}
                  </div>
                )}
                {selected.reviewItems.length ? (
                  <ul className="cb-mini-list">
                    {selected.reviewItems.slice(0, 3).map(item => (
                      <li key={`${item.paperId}:${item.questionId}`}>{item.prompt || item.title}</li>
                    ))}
                  </ul>
                ) : <p className="cb-muted">当前概念暂无未消化错题。</p>}
              </div>
              <div className="mv2-item-actions">
                <Button variant="text" size="sm"
                  onClick={() => navigateTo(`/materials?tab=graph&focus=${encodeURIComponent(selected.id)}`)}>
                  在图谱定位
                </Button>
              </div>
            </SurfaceCard>
          )}
        </div>
      )}
    </section>
  );
}

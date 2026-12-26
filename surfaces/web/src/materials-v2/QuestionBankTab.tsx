import { proposalChanged } from '../proposal-events';
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  api, ApiError, authorIqdbQuestions, describeAuthoringError, describeAuthoringOrigin, formatLearnerError,
  listDurableJobs, requestId, sanitizeLearnerText, submissionId, subscribeDurableJobEvents,
  type AuthoringUiError, type AuthorQuestionsInput, type AuthorQuestionsResponse, type DurableJobRecord, type QuestionSelectionPlan,
} from '../api';
import { AnswerCorrection, submissionTarget } from '../memory-overview/InlineCorrection';
import { AuthoringFeedback } from '../AuthoringFeedback';
import { QuestionFormatPicker, useQuestionFormat } from '../QuestionFormatPicker';
import { SelectionPlanPanel } from '../SelectionPlanPanel';
import { paperPracticePath } from '../builtin-packs';
import { subscribeDeletionWatermark } from '../deletion-watermark';
import { useDraftWatermark } from '../draft-watermark';
import { Icon } from '../icons';
import { assessmentNote } from '../learning-labels.ts';
import { Message } from '../message';
import { navigateHref } from '../shared/safe-navigation';
import { Banner, Button, Chip, ConnectedGroup, Disclosure, EmptyState, LoadingIndicator, SideSheet, SurfaceCard } from '../ui';
import { ArchetypeClustersPanel } from './ArchetypeClustersPanel';
import { CiteIcon, PromptDisclosure, ViewProvenanceLink } from './ProvenanceWidgets';
import { MASTERY_META, normalizeArchetypeFolding, normalizeBankQuestions, normalizeMistakeItems } from './archetype-adapter';
import type {
  CompanionCitationPayload, NormalizedBankQuestion, NormalizedMistakeItem, PracticeQuestionPayload,
  QuestionBankTabProps, RawMistakeEntry, RawQuestionCatalogResponse,
} from './types';
import './materials-v2.css';

interface TeachingNotice {
  readonly key: string; readonly tone: 'success' | 'error'; readonly text: string;
  readonly linkHref?: string; readonly linkLabel?: string; readonly sourceConfirm?: { readonly busy: boolean };
}
interface AuthoredResult {
  readonly count: number; readonly href: string; readonly origin: string | null;
  readonly fromPool: boolean; readonly interactive: boolean; readonly selectionPlan?: QuestionSelectionPlan;
  readonly verificationNotes: readonly string[];
}
type AuthorConcept = { readonly id: string; readonly title: string; readonly discipline?: string; readonly entityKind?: string };
interface CardSharedProps {
  readonly isBusy: boolean; readonly isAnyBusy: boolean; readonly isCited: boolean;
  readonly onPractice: (actionKey: string, payload: PracticeQuestionPayload) => void;
  readonly onCite: (citeKey: string, payload: CompanionCitationPayload) => void;
  readonly onNavigate?: ((href: string) => void) | undefined;
}

const SOURCE_TEACHING_REQUIRED_CODE = 'source_teaching_required';
const SOURCE_TEACHING_RETRYABLE_CODES = new Set([SOURCE_TEACHING_REQUIRED_CODE, 'source_teaching_retryable']);
const REVALIDATE_COOLDOWN_MS = 30_000;

const readServerMessage = (failure: unknown): string | undefined =>
  failure instanceof ApiError && failure.message && failure.message !== `HTTP ${failure.status}` ? failure.message : undefined;

function describeCompoundGaps(gaps: readonly string[]): string {
  if (gaps.includes('question_unavailable')) return '部分小问当前不可读取或未获准教学授权。';
  if (gaps.some(g => g === 'draft' || g === 'needs_verification' || g === 'restricted')) return '还有几道小问需要核对。';
  return gaps.includes('duration_unestimated') ? '整组练习时长尚未估算完成。' : '题目信息校验未通过，请刷新后再试。';
}

const matchesQuery = (query: string, fields: readonly (string | null | undefined)[]): boolean =>
  !query || fields.some(f => f && f.toLowerCase().includes(query));

function authorChoice(item: string | AuthorConcept | NormalizedMistakeItem) {
  if (typeof item === 'string') return { value: `subject:${item}`, label: sanitizeLearnerText(item) };
  const title = sanitizeLearnerText(item.title);
  if (!('key' in item)) return { value: `concept:${item.id}`, label: title };
  const prompt = Array.from(sanitizeLearnerText(item.prompt)).slice(0, 48).join('');
  return { value: `mistake:${item.key}`, label: [title, prompt].filter(Boolean).join(' · ') };
}

function authoringTarget(selection: string, mistakes: readonly NormalizedMistakeItem[]): Partial<AuthorQuestionsInput> {
  if (selection.startsWith('concept:')) return { conceptId: selection.slice('concept:'.length) };
  if (selection.startsWith('subject:')) return { subject: selection.slice('subject:'.length) };
  const mistake = mistakes.find(m => `mistake:${m.key}` === selection);
  if (!mistake?.attemptId) return {};
  return {
    mode: mistake.sourceRef ? 'mistake_variant' : 'concept_gap',
    attemptId: mistake.attemptId,
    mistakeItemId: mistake.questionId,
    ...(mistake.sourceRef ? { sourceQuestionId: mistake.sourceRef.id } : {}),
  };
}

function resolveSourceMaterialHref(question: NormalizedBankQuestion) {
  return question.sourceMaterialId ? '/materials/saved/' + encodeURIComponent(question.sourceMaterialId) : '/materials?tab=originals';
}

function practiceStatus(q: NormalizedBankQuestion) {
  if (q.sourceTeachingRequired) return '原件尚未授权教学。请先核对来源，再决定是否开放。';
  if (!q.teachingAuthorized) return '仅入库。需开放本题及所需来源的教学用途后再核对练习资格。';
  if (q.compound) {
    const { practiceRefs, partCount } = q.compound;
    return `可练 ${practiceRefs.length}/${partCount} 小问。仅选获准且具备练习依据的小问，整组时长未估算。`;
  }
  if (q.status === 'release_ready') return '已获教学授权并通过验收，可正式判分。';
  if (q.canPractice) return '已获教学授权，可非正式练习。尚未独立验收，请自行核对结果。';
  if (q.status === 'restricted' || q.rejected) return '当前题版受限或验收未通过，核对并更正后才可继续。';
  return q.status === 'draft'
    ? '已获教学授权。缺作答格式或评分细则，组卷时长未估算。' +
      (q.sourceMaterialId ? '可回原题卡核对，勾选已确认题目生成微卷。' : '需先补齐判分依据。')
    : '已获教学授权。当前题版仍需独立验收，组卷时长未估算，暂不可正式判分。';
}

async function issueBankPaper(payload: PracticeQuestionPayload): Promise<{ href?: string; error?: string }> {
  let body: Record<string, unknown> = { requestId: submissionId(), sourceRef: payload.sourceRef };
  if (payload.kind === 'bank-compound') {
    const refs = payload.questionRefs!;
    const proposal = await api<{
      proposalId: string; questionRefs: readonly { id: string; rev: number }[]; next: string; gaps: readonly string[];
    }>('/iqdb/proposals', {
      method: 'POST',
      body: {
        requestId: submissionId(), need: payload.title || '复合大题',
        durationMinutes: Math.max(5, refs.length * 5), coverage: [], questionRefs: refs,
      },
    });
    if (proposal.next !== 'issue' || !proposal.questionRefs?.length) {
      return { error: `暂不能整组开练：${describeCompoundGaps(proposal.gaps)}` };
    }
    body = { requestId: submissionId(), proposalId: proposal.proposalId };
  }
  const receipt = await api<{ id: string }>('/iqdb/papers', { method: 'POST', body });
  return { href: `/papers/${encodeURIComponent(receipt.id)}` };
}

function CardCiteProvenance({
  isCited, onCiteClick, provenanceId, onNavigate,
}: { isCited: boolean; onCiteClick: () => void; provenanceId: string | undefined; onNavigate?: ((href: string) => void) | undefined }) {
  return (
    <>
      <Button variant="text" size="sm" icon={<CiteIcon />} onClick={onCiteClick}>{isCited ? '已引用' : '引用到同伴'}</Button>
      <ViewProvenanceLink id={provenanceId} onNavigate={onNavigate} />
    </>
  );
}

const FlatQuestionCard = memo(function FlatQuestionCard({
  question, isBusy, isAnyBusy, isCited, teachingBusy, notice, onPractice, onCite, onTeachingAuth, onNavigate,
}: CardSharedProps & {
  readonly question: NormalizedBankQuestion; readonly teachingBusy: boolean; readonly notice: TeachingNotice | null;
  readonly onTeachingAuth: (question: NormalizedBankQuestion, includeSource: boolean) => void;
}) {
  const actionKey = `bank:${question.key}`;
  const masteryMeta = question.mastery ? MASTERY_META[question.mastery] : null;
  const metaLabel = [question.dateLabel, question.sourceLabel].filter(Boolean).join(' · ');
  const compound = question.compound && question.compound.partCount > 0 ? question.compound : undefined;
  const optMeta = {
    ...(question.mastery ? { mastery: question.mastery } : {}),
    ...(question.sourceLabel ? { anchorLabel: question.sourceLabel } : {}),
  };
  const pracBtn = (label: string, payload: PracticeQuestionPayload, extraDisabled = false) => (
    <Button
      variant="tonal" size="sm" loading={isBusy} disabled={(isAnyBusy && !isBusy) || extraDisabled}
      onClick={() => onPractice(actionKey, payload)}
    >{label}</Button>
  );
  return (
    <SurfaceCard as="article" tone="low" pad="compact" className="mv2-item-card">
      <div className="mv2-card-meta">
        {metaLabel && <span className="mv2-anchor-source">{metaLabel}</span>}
        {!question.teachingAuthorized ? <Chip tone="neutral">仅保存</Chip>
          : masteryMeta ? <Chip tone={masteryMeta.chipTone}>{masteryMeta.label}</Chip>
            : <Chip tone={question.canPractice ? 'sage' : 'neutral'}>{question.statusLabel}</Chip>}
        {question.exposureCount && <Chip tone="neutral">已呈现 {question.exposureCount} 次</Chip>}
        {compound && <Chip tone="info">复合大题 · {compound.partCount} 小问</Chip>}
      </div>
      <h3 className="mv2-item-title">{question.title}</h3>
      {question.verificationSummary && <p className="mv2-author-label">{assessmentNote(question.verificationSummary)}</p>}
      {compound && question.summary && <div className="mv2-compound-summary"><Message text={question.summary} /></div>}
      <PromptDisclosure prompt={question.prompt} structure={question.structure} summary={question.summary} />
      <p className="mv2-notice-text">{practiceStatus(question)}{' '}
        {question.sourceMaterialId && <a href={resolveSourceMaterialHref(question)}>核对原题卡</a>}
      </p>
      <div className="mv2-item-actions">
        {question.teachingAuthorized ? (
          compound
            ? pracBtn(
                isBusy ? '正在开卷…'
                  : compound.practiceRefs.length ? `题组开练 ${compound.practiceRefs.length}/${compound.partCount}` : '小问待验收',
                { kind: 'bank-compound', title: question.title, prompt: question.prompt, questionRefs: compound.practiceRefs, ...optMeta },
                compound.practiceRefs.length === 0,
              )
            : question.canPractice && pracBtn(
                isBusy ? '正在开练…' : question.status === 'release_ready' ? '单题开练' : '非正式练习',
                { kind: 'bank-question', title: question.title, prompt: question.prompt, sourceRef: question.sourceRef, ...optMeta },
              )
        ) : (
          <Button
            variant="tonal" size="sm" loading={teachingBusy && (notice === null || notice.sourceConfirm?.busy === true)}
            onClick={() => onTeachingAuth(question, false)}
          >{teachingBusy && notice === null ? '正在授权…' : '允许用于出题与练习'}</Button>
        )}
        <CardCiteProvenance
          isCited={isCited} provenanceId={question.sourceRef.id} onNavigate={onNavigate}
          onCiteClick={() => onCite(`cite-bank:${question.key}`, {
            kind: 'question', title: question.title, prompt: question.prompt, questionRef: question.sourceRef,
            ...(question.sourceLabel ? { sourceLabel: question.sourceLabel } : {}),
            ...(question.mastery ? { mastery: question.mastery } : {}),
          })}
        />
      </div>
      {notice && (
        <Banner tone={notice.tone === 'success' ? 'sage' : 'danger'}>
          <p className="mv2-notice-text">
            {notice.text}
            {notice.linkHref && <> <a className="mv2-notice-link" href={notice.linkHref}>{notice.linkLabel ?? '查看'}</a></>}
          </p>
          {notice.sourceConfirm && !question.teachingAuthorized && (
            <div className="mv2-source-confirm">
              <p className="mv2-source-confirm-note">确认后会同时开放对应来源原件的教学授权，原件会与本题一起用于出题与练习。</p>
              <Button variant="tonal" size="sm" loading={notice.sourceConfirm.busy} onClick={() => onTeachingAuth(question, true)}>
                {notice.sourceConfirm.busy ? '正在同时开放…' : '确认同时开放来源原件与本题'}
              </Button>
            </div>
          )}
        </Banner>
      )}
    </SurfaceCard>
  );
});

const MistakeCard = memo(function MistakeCard({
  mistake, isBusy, isAnyBusy, isCited, onPractice, onCite, onNavigate,
}: CardSharedProps & { readonly mistake: NormalizedMistakeItem }) {
  return (
    <SurfaceCard as="article" tone="low" pad="compact" className="mv2-item-card">
      <div className="mv2-card-meta">
        <span className="mv2-anchor-source">{[mistake.occurredAt, mistake.title].filter(Boolean).join(' · ')}</span>
        <Chip tone="danger">错题</Chip>
        {mistake.recurringCount !== null && <Chip tone="amber">同类 ×{mistake.recurringCount}</Chip>}
        {mistake.conceptId && (
          <AnswerCorrection conceptId={mistake.conceptId} targetSubmissionId={submissionTarget(mistake.attemptId, mistake.questionId)} />
        )}
      </div>
      <div className="mv2-mistake-prompt"><Message text={mistake.prompt} /></div>
      {mistake.answer && (
        <div className="mv2-mistake-answer">
          <span>上次作答</span>
          <div className="mv2-mistake-answer-body"><Message text={mistake.answer} /></div>
        </div>
      )}
      {(mistake.expected || mistake.explanation) && (
        <Disclosure variant="card" lazy className="mv2-prompt-details" summary="看参考答案与解析">
          <div className="mv2-prompt-body">
            {mistake.expected && <div className="mv2-expected-answer"><Message text={mistake.expected} /></div>}
            {mistake.explanation && <Message text={assessmentNote(mistake.explanation)} />}
          </div>
        </Disclosure>
      )}
      <div className="mv2-item-actions">
        <Button
          variant="tonal" size="sm" loading={isBusy} disabled={isAnyBusy && !isBusy}
          onClick={() => onPractice(`mistake:${mistake.key}`, {
            kind: 'mistake-retry', title: mistake.title, prompt: mistake.prompt,
            paperId: mistake.paperId, questionId: mistake.questionId, anchorLabel: mistake.title,
            ...(mistake.sourceRef ? { sourceRef: mistake.sourceRef } : {}),
          })}
        >{isBusy ? '正在打开…' : '回原卷重做'}</Button>
        <CardCiteProvenance
          isCited={isCited} provenanceId={mistake.sourceRef?.id} onNavigate={onNavigate}
          onCiteClick={() => onCite(`cite-mistake:${mistake.key}`, {
            kind: 'mistake', title: mistake.title, prompt: mistake.prompt, sourceLabel: mistake.title,
            lastAnswer: mistake.answer, expected: mistake.expected, paperId: mistake.paperId,
            ...(mistake.sourceRef ? { questionRef: mistake.sourceRef } : {}),
          })}
        />
      </div>
    </SurfaceCard>
  );
});

function CardSubsection({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return (
    <section className="mv2-stack" aria-label={title}>
      <h3 className="mv2-subsection-title">{title}（{count}）</h3>
      <div className="mv2-card-grid">{children}</div>
    </section>
  );
}

export function QuestionBankTab({ onPracticeQuestion, onCiteToCompanion, onNavigate, headerAction }: QuestionBankTabProps) {
  const watermark = useDraftWatermark();
  const [foldByArchetype, setFoldByArchetype] = useState(true);
  const [mistakesOnly, setMistakesOnly] = useState(false);
  const [searchText, setSearchText] = useState('');
  const deferredSearch = useDeferredValue(searchText);
  const [catalogState, setCatalogState] = useState<{
    catalog?: RawQuestionCatalogResponse; mistakes?: readonly RawMistakeEntry[]; loading: boolean; error: string | null;
  }>({ loading: false, error: null });
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [citedKey, setCitedKey] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [teachingBusyKey, setTeachingBusyKey] = useState<string | null>(null);
  const [teachingNotice, setTeachingNotice] = useState<TeachingNotice | null>(null);
  const [authorSheetOpen, setAuthorSheetOpen] = useState(false);
  const [authorSelection, setAuthorSelection] = useState('auto');
  const [direction, setDirection] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [authorConcepts, setAuthorConcepts] = useState<readonly AuthorConcept[]>([]);
  const [authoring, setAuthoring] = useState<{ busy: boolean; error: AuthoringUiError | null; result: AuthoredResult | null }>({
    busy: false, error: null, result: null,
  });
  const [authorFormat, setAuthorFormat] = useQuestionFormat();
  const [bgAuthorJob, setBgAuthorJob] = useState<DurableJobRecord<AuthorQuestionsResponse> | null>(null);

  const citeTimerRef = useRef<number | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const lastLoadedRef = useRef(0);
  const busyRefs = useRef({ authoring: false, practice: false, teaching: false });

  const reload = useCallback(async (silent = false) => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    if (!silent) setCatalogState(prev => ({ ...prev, loading: true, error: null }));
    const options = { signal: controller.signal, cache: 'no-store' as const };
    const [catalog, review] = await Promise.allSettled([
      api<RawQuestionCatalogResponse>('/iqdb/questions', options),
      api<RawMistakeEntry[]>('/review', options),
    ]);
    if (controller.signal.aborted) return;
    lastLoadedRef.current = Date.now();
    setCatalogState({
      ...(catalog.status === 'fulfilled' ? { catalog: catalog.value } : {}),
      ...(review.status === 'fulfilled' ? { mistakes: review.value } : {}),
      loading: false,
      error: catalog.status === 'rejected' ? '暂时无法读取题库内容，请稍后重试。' : null,
    });
  }, []);

  useEffect(() => {
    void reload(false);
    const onDeletion = () => {
      setCatalogState({ loading: true, error: null });
      void reload(true);
    };
    const unsubscribeDeletion = subscribeDeletionWatermark(onDeletion);
    const listeners: readonly [EventTarget, string, EventListener][] = [
      [window, proposalChanged.name, () => void reload(true)],
      [document, 'visibilitychange', () => {
        if (document.visibilityState === 'visible' && Date.now() - lastLoadedRef.current > REVALIDATE_COOLDOWN_MS) void reload(true);
      }],
      [window, 'pageshow', ((e: PageTransitionEvent) => { if (e.persisted) void reload(true); }) as EventListener],
    ];
    for (const [target, event, handler] of listeners) target.addEventListener(event, handler);
    return () => {
      requestRef.current?.abort();
      unsubscribeDeletion();
      for (const [target, event, handler] of listeners) target.removeEventListener(event, handler);
    };
  }, [reload]);

  useEffect(() => () => { if (citeTimerRef.current !== null) window.clearTimeout(citeTimerRef.current); }, []);

  useEffect(() => {
    if (!authorSheetOpen) return;
    const controller = new AbortController();
    void api<{ nodes?: readonly AuthorConcept[] }>('/knowledge/graph?purpose=teaching', { signal: controller.signal }).then(
      graph => {
        if (!controller.signal.aborted) setAuthorConcepts((graph.nodes ?? []).filter(c => !c.entityKind || c.entityKind === 'concept'));
      },
      () => { if (!controller.signal.aborted) setAuthorConcepts([]); },
    );
    return () => controller.abort();
  }, [authorSheetOpen]);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const jobs = await listDurableJobs<AuthorQuestionsResponse>('iqdb_author', 'running', 1, controller.signal);
        const active = !controller.signal.aborted ? jobs[0] : undefined;
        if (!active) return;
        setBgAuthorJob(active);
        const result = await subscribeDurableJobEvents<AuthorQuestionsResponse>(active.id, undefined, controller.signal, 0);
        if (controller.signal.aborted) return;
        const count = result?.questions?.length ?? 0;
        setActionNotice(count > 0 ? `后台出题已完成，已补充 ${count} 道题目并刷新题库。` : '后台出题已完成，已刷新题库。');
        void reload(true);
      } catch { /* ignore background watcher errors */ } finally {
        if (!controller.signal.aborted) setBgAuthorJob(null);
      }
    })();
    return () => controller.abort();
  }, [reload]);

  const questions = useMemo(() => normalizeBankQuestions(catalogState.catalog?.questions), [catalogState.catalog]);
  const mistakes = useMemo(() => normalizeMistakeItems(catalogState.mistakes), [catalogState.mistakes]);
  const authorMistakes = mistakes.filter(mistake => mistake.attemptId && mistake.prompt).slice(0, 8);
  const authorSubjects = [...new Set(authorConcepts.flatMap(c => c.discipline && c.discipline !== '未分类' ? [c.discipline] : []))];
  const directions = [
    { value: 'subject', label: '学科', items: authorSubjects },
    { value: 'concept', label: '概念', items: authorConcepts },
    { value: 'mistake', label: '近期错题', items: authorMistakes },
  ].filter(group => group.items.length);
  const group = directions.find(option => option.value === direction);
  const choices = group?.items ?? [];
  function changeDirection(next: string) {
    setDirection(next);
    setExpanded(false);
    setAuthorSelection('auto');
  }
  const target = authoringTarget(authorSelection, authorMistakes);
  const automatic = !group && authorSelection === 'auto';
  const canAuthor = automatic ||
    (target.conceptId && authorConcepts.some(c => c.id === target.conceptId)) ||
    (target.subject && authorSubjects.includes(target.subject)) || Boolean(target.attemptId);
  const folding = useMemo(() => normalizeArchetypeFolding(catalogState.catalog?.archetypeFolding), [catalogState.catalog]);
  const query = deferredSearch.trim().toLowerCase();

  const visibleClusters = useMemo(() => folding.clusters.filter(c =>
    (!mistakesOnly || c.counts.unsteady > 0)
    && matchesQuery(query, [c.title, ...c.variationDimensions, ...c.members.flatMap(m => [m.title, m.sourceLabel])]),
  ), [folding.clusters, mistakesOnly, query]);
  const visibleQuestions = useMemo(
    () => questions.filter(q => matchesQuery(query, [q.title, q.prompt, q.sourceLabel, q.dateLabel])), [query, questions],
  );
  const visibleMistakes = useMemo(
    () => mistakes.filter(m => matchesQuery(query, [m.title, m.prompt, m.answer, m.expected, m.explanation])), [mistakes, query],
  );
  const visibleStandalone = mistakesOnly ? [] : visibleQuestions.filter(q => folding.standaloneQuestionIds.has(q.sourceRef.id));
  const navigateTo = useCallback((href: string) => navigateHref(href, onNavigate), [onNavigate]);

  const authorGapQuestions = async () => {
    if (!canAuthor || authoring.busy || busyRefs.current.authoring) return;
    busyRefs.current.authoring = true;
    setAuthoring({ busy: true, error: null, result: null });
    try {
      const result = await authorIqdbQuestions({
        requestId: requestId(), mode: 'concept_gap', count: 2, issuePaper: false, format: authorFormat, ...target,
      });
      if (!result.questions.length) throw new Error('暂时没能生成新题，请稍后重试。');
      setAuthoring({
        busy: false, error: null,
        result: {
          count: result.questions.length, href: result.questions[0]!.href, origin: describeAuthoringOrigin(result),
          fromPool: result.source === 'variant_pool', interactive: result.questions.some(q => q.format === 'interactive'),
          verificationNotes: [...new Set(result.questions.flatMap(q =>
            q.verificationStatus === 'unverified_ai' || q.verification?.status === 'unverified'
              ? [assessmentNote(q.verification?.summary || '待人工核验')] : [],
          ))],
          ...(result.selectionPlan ? { selectionPlan: result.selectionPlan } : {}),
        },
      });
      void reload(true);
    } catch (failure) {
      setAuthoring({ busy: false, error: describeAuthoringError(failure), result: null });
    } finally { busyRefs.current.authoring = false; }
  };

  const handlePractice = useCallback(async (actionKey: string, payload: PracticeQuestionPayload) => {
    if (busyRefs.current.practice) return;
    setActionNotice(null);
    if (!onPracticeQuestion) {
      if (payload.kind === 'mistake-retry' && payload.paperId) return navigateTo(paperPracticePath(payload.paperId));
      if (payload.kind === 'bank-compound' && !payload.questionRefs?.length) {
        return setActionNotice('还有几道小问需要核对，暂时不能整组练习。');
      }
      if (payload.kind !== 'bank-compound' && !payload.sourceRef) return setActionNotice('当前题目暂未绑定可直接开练的试卷入口。');
      if (!watermark.ready) return setActionNotice('正在同步当前学习状态，请稍后再试。');
    }
    busyRefs.current.practice = true;
    setBusyActionKey(actionKey);
    try {
      if (onPracticeQuestion) {
        await onPracticeQuestion(payload);
      } else {
        const res = await issueBankPaper(payload);
        if (res.error) return setActionNotice(res.error);
        if (res.href) navigateTo(res.href);
      }
    } catch (failure) {
      const fallback = onPracticeQuestion ? '暂时未能进入作答，请重试。' : '暂时未能开卷，请重试。';
      setActionNotice(formatLearnerError(failure, fallback));
    } finally {
      busyRefs.current.practice = false;
      setBusyActionKey(null);
    }
  }, [navigateTo, onPracticeQuestion, watermark.ready]);

  const handleCite = useCallback(async (citeKey: string, payload: CompanionCitationPayload) => {
    setActionNotice(null);
    if (!onCiteToCompanion) return navigateTo('/companion');
    try {
      await onCiteToCompanion(payload);
      setCitedKey(citeKey);
      setActionNotice(`已将「${payload.title}」引用到学习同伴。`);
      if (citeTimerRef.current !== null) window.clearTimeout(citeTimerRef.current);
      citeTimerRef.current = window.setTimeout(() => setCitedKey(null), 2400);
    } catch (failure) {
      setActionNotice(formatLearnerError(failure, '暂时未能引用到学习同伴。'));
    }
  }, [navigateTo, onCiteToCompanion]);

  const handleTeachingAuth = useCallback(async (question: NormalizedBankQuestion, includeSource: boolean) => {
    if (busyRefs.current.teaching) return;
    const teachingKey = `teaching:${question.sourceRef.id}`;
    busyRefs.current.teaching = true;
    setTeachingBusyKey(teachingKey);
    if (includeSource) {
      setTeachingNotice(prev => (prev?.key === teachingKey ? { ...prev, sourceConfirm: { busy: true } } : prev));
    } else setTeachingNotice(null);
    try {
      let target = question;
      if (includeSource) {
        const catalog = await api<RawQuestionCatalogResponse>('/iqdb/questions', { cache: 'no-store' });
        const latest = normalizeBankQuestions(catalog.questions).find(item => item.sourceRef.id === question.sourceRef.id);
        if (!latest) {
          setTeachingNotice({ key: teachingKey, tone: 'error', text: '暂时找不到这道题的最新记录，请刷新后再试。' });
          void reload(true);
          return;
        }
        target = latest;
      }
      const result = await api<{ changed: boolean; sourceMaterialAuthorized: boolean }>(
        `/iqdb/questions/${encodeURIComponent(target.sourceRef.id)}/teaching`,
        {
          method: 'PUT',
          body: {
            requestId: requestId(), expectedRev: target.sourceRef.rev, allowed: true,
            ...(includeSource ? { includeSourceMaterial: true } : {}),
          },
        },
      );
      const text = includeSource
        ? (result.sourceMaterialAuthorized ? '已同时开放来源原件与本题，可用于出题与练习' : '已允许用于出题与练习')
        : (result.changed ? '已允许用于出题与练习' : '你已允许用这道题出题和练习');
      setTeachingNotice({ key: teachingKey, tone: 'success', text });
      void reload(true);
    } catch (failure) {
      const serverMessage = readServerMessage(failure);
      const code = failure instanceof ApiError ? failure.code : undefined;
      const isConflict = failure instanceof ApiError && failure.status === 409;
      const fallbackErr = includeSource ? '暂时未能同时开放来源原件与本题，请稍后重试。' : '暂时未能更新教学授权，请稍后重试。';
      const text = serverMessage ?? (isConflict ? '记录状态已更新，正在刷新…' : fallbackErr);
      const sourceDenied = !includeSource && isConflict && code === SOURCE_TEACHING_REQUIRED_CODE;
      const link = sourceDenied
        ? { linkHref: resolveSourceMaterialHref(question), linkLabel: '去原件页开放教学权限' }
        : undefined;
      const canRetry = includeSource && isConflict && code !== undefined && SOURCE_TEACHING_RETRYABLE_CODES.has(code);
      setTeachingNotice({
        key: teachingKey, tone: 'error', text, ...(link ?? {}),
        ...(sourceDenied || canRetry ? { sourceConfirm: { busy: false } } : {}),
      });
      if (isConflict) void reload(true);
    } finally {
      busyRefs.current.teaching = false;
      setTeachingBusyKey(null);
    }
  }, [reload]);

  const showFoldingToggle = folding.clusters.length > 0;
  const showFoldedView = foldByArchetype && showFoldingToggle;
  const sharedCardProps = { isAnyBusy: busyActionKey !== null, onPractice: handlePractice, onCite: handleCite, onNavigate };

  const renderBankCard = (question: NormalizedBankQuestion) => {
    const tKey = `teaching:${question.sourceRef.id}`;
    return (
      <FlatQuestionCard
        key={question.key} question={question} {...sharedCardProps} onTeachingAuth={(q, inc) => void handleTeachingAuth(q, inc)}
        isBusy={busyActionKey === `bank:${question.key}`} isCited={citedKey === `cite-bank:${question.key}`}
        teachingBusy={teachingBusyKey === tKey} notice={teachingNotice?.key === tKey ? teachingNotice : null}
      />
    );
  };
  const renderMistakeCard = (mistake: NormalizedMistakeItem) => (
    <MistakeCard
      key={mistake.key} mistake={mistake} {...sharedCardProps}
      isBusy={busyActionKey === `mistake:${mistake.key}`} isCited={citedKey === `cite-mistake:${mistake.key}`}
    />
  );

  const flatItems = mistakesOnly ? visibleMistakes.map(renderMistakeCard) : visibleQuestions.map(renderBankCard);
  const flatEmpty = mistakesOnly
    ? {
        title: query ? '没有匹配的错题' : '还没有待回看的错题',
        description: query
          ? '可以调整搜索词，或关闭「只看错题」查看全部题库。'
          : '练习中答错的题目会自动收在这里，随时可回原卷重做或引用给同伴一起分析。',
      }
    : {
        title: query ? '没有匹配的题目' : '暂时没有获准用于学习的题目',
        description: query ? '试试清空搜索框，或切换到「只看错题」查看历史错题。' : '导入试卷或交入学习材料后，题目会出现在这里。',
      };
  const clusterEmptyDesc = query
    ? '试试换一个关键词，或清空搜索查看全部母题。'
    : mistakesOnly ? '已掌握的母题已收起。关闭「只看错题」就能查看全部母题。' : '导入练习卷后，同一类题会放在一张母题卡片里。';

  return (
    <section className="mv2-bank" aria-label="题库与错题">
      <div className="mv2-bank-toolbar">
        {showFoldingToggle && (
          <ConnectedGroup
            size="sm" ariaLabel="题库视图切换" value={showFoldedView ? 'clusters' : 'flat'}
            onChange={next => setFoldByArchetype(next === 'clusters')}
            options={[{ value: 'clusters', label: '按母题' }, { value: 'flat', label: '全部题' }]}
          />
        )}
        <Chip selected={mistakesOnly} tone={mistakesOnly ? 'danger' : 'neutral'} onClick={() => setMistakesOnly(prev => !prev)}>
          只看错题{mistakes.length > 0 ? ` (${mistakes.length})` : ''}
        </Chip>
        <label className="mv2-search">
          <Icon name="search" />
          <input
            type="search" aria-label="搜索题库与错题" value={searchText}
            onChange={e => setSearchText(e.target.value)} placeholder="搜索母题、题目或来源…"
          />
          {searchText && (
            <button type="button" className="mv2-search-clear" aria-label="清除搜索词" onClick={() => setSearchText('')}>
              <Icon name="close" />
            </button>
          )}
        </label>
        {headerAction && <div className="mv2-toolbar-extra">{headerAction}</div>}
        <Button variant="tonal" size="sm" icon={<Icon name="plus" />} onClick={() => setAuthorSheetOpen(true)}>AI 补题</Button>
      </div>

      {bgAuthorJob && !authoring.busy && <Banner tone="info">后台正在补题，完成后会自动刷新题库…</Banner>}
      {actionNotice && <Banner tone="sage" onDismiss={() => setActionNotice(null)}>{actionNotice}</Banner>}
      {catalogState.error && (
        <Banner tone="danger" action={<Button variant="text" size="sm" onClick={() => void reload(false)}>重试</Button>}>
          {catalogState.error}
        </Banner>
      )}

      {catalogState.loading && !questions.length && !mistakes.length && !folding.clusters.length ? (
        <SurfaceCard tone="low" pad="comfortable"><LoadingIndicator label="正在整理题库与错题…" /></SurfaceCard>
      ) : showFoldedView ? (
        <div className="mv2-stack">
          <ArchetypeClustersPanel
            clusters={visibleClusters} mistakesOnly={mistakesOnly} citedKey={citedKey} onCite={handleCite} onNavigate={onNavigate}
            emptyTitle={query ? '没有匹配的母题' : mistakesOnly ? '暂时没有需要巩固的题' : '还没有整理好的母题'}
            emptyDescription={clusterEmptyDesc}
          />
          {visibleStandalone.length > 0 && (
            <CardSubsection title="未归入母题的题目" count={visibleStandalone.length}>{visibleStandalone.map(renderBankCard)}</CardSubsection>
          )}
          {mistakesOnly && visibleMistakes.length > 0 && (
            <CardSubsection title="其他待回看错题" count={visibleMistakes.length}>{visibleMistakes.map(renderMistakeCard)}</CardSubsection>
          )}
        </div>
      ) : flatItems.length > 0 ? <div className="mv2-card-grid">{flatItems}</div> : <EmptyState {...flatEmpty} />}

      <SideSheet
        open={authorSheetOpen} onClose={() => setAuthorSheetOpen(false)}
        title="AI 补题" mobileMode="bottom-sheet"
      >
        <div className="mv2-author-sheet">
          <fieldset className="mv2-author-field" disabled={authoring.busy}>
            <legend className="mv2-author-label">补题方向</legend>
            <Chip selected={automatic} onClick={() => changeDirection('')}>按当前缺口自动补</Chip>
            {directions.length > 0 && <ConnectedGroup size="sm" ariaLabel="按什么补题" role="group"
              options={directions} value={direction} onChange={changeDirection} />}
            {group && (
              <div className="mv2-author-choices" role="group" aria-label={group.label}>
                {(expanded ? choices : choices.slice(0, 6)).map(authorChoice).map(({ value, label }, index) => (
                  <Chip key={value} selected={value === authorSelection} onClick={() => setAuthorSelection(value)}>
                    {label || `${group.label} ${index + 1}`}
                  </Chip>
                ))}
                {!expanded && choices.length > 6 && (
                  <Button variant="text" size="sm" onClick={() => setExpanded(true)}>展开更多</Button>
                )}
              </div>
            )}
          </fieldset>
          <div className="mv2-author-field">
            <span className="mv2-author-label">出题作答形态</span>
            <QuestionFormatPicker value={authorFormat} onChange={setAuthorFormat} disabled={authoring.busy} />
          </div>
          <Button
            variant="filled" loading={authoring.busy} disabled={!canAuthor}
            icon={<Icon name="plus" />} onClick={() => void authorGapQuestions()}
          >
            {authoring.busy ? '正在补题…' : '立即补题'}
          </Button>
          {authoring.error && (
            <AuthoringFeedback error={authoring.error} className="m3-banner" linkClassName="mv2-notice-link" onNavigate={onNavigate} />
          )}
          {authoring.result && (
            <Banner
              tone="sage"
              action={<Button variant="tonal" size="sm" href={authoring.result.href} onNavigate={onNavigate}>打开第一题</Button>}
            >
              {authoring.result.origin ? `${authoring.result.origin} · ` : ''}
              {authoring.result.fromPool
                ? `已从题库调出 ${authoring.result.count} 道题目。`
                : `已生成 ${authoring.result.count} 道题目并加入题库。`}
              {authoring.result.interactive ? '（含交互画板题）' : ''}
            </Banner>
          )}
          {authoring.result?.verificationNotes.map(note => <Banner key={note} tone="info">{note}</Banner>)}
          {authoring.result?.selectionPlan && <SelectionPlanPanel source={authoring.result.selectionPlan} onNavigate={onNavigate} />}
        </div>
      </SideSheet>
    </section>
  );
}

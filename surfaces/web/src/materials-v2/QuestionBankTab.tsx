import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  ApiError,
  authorIqdbQuestions,
  describeAuthoringError,
  describeAuthoringOrigin,
  listDurableJobs,
  requestId,
  submissionId,
  subscribeDurableJobEvents,
  type AuthoringUiError,
  type AuthorQuestionsResponse,
  type DurableJobRecord,
} from '../api';
import { AuthoringFeedback } from '../AuthoringFeedback';
import { QuestionFormatPicker, useQuestionFormat } from '../QuestionFormatPicker';
import { SelectionPlanPanel } from '../SelectionPlanPanel';
import { paperPracticePath } from '../builtin-packs';
import { latestKey } from '../deletion-watermark';
import { useDraftWatermark } from '../draft-watermark';
import { Icon } from '../icons';
import { Message } from '../message';
import { navigateHref } from '../shared/safe-navigation';
import { Banner, Button, Chip, ConnectedGroup, Disclosure, EmptyState, LoadingIndicator, SideSheet, SurfaceCard, type ChipTone } from '../ui';
import { ArchetypeClustersPanel } from './ArchetypeClustersPanel';
import { CiteIcon, PromptDisclosure, ViewProvenanceLink } from './ProvenanceWidgets';
import {
  extractFoldingPayload,
  filterClustersForMistakes,
  MASTERY_META,
  normalizeArchetypeFolding,
  normalizeBankQuestions,
  normalizeMistakeItems,
} from './archetype-adapter';
import type {
  CompanionCitationPayload,
  NormalizedArchetypeMember,
  NormalizedBankQuestion,
  NormalizedMasteryState,
  NormalizedMistakeItem,
  PracticeQuestionPayload,
  QuestionBankTabProps,
  RawArchetypeFoldingPayload,
  RawBankQuestion,
  RawMistakeEntry,
  RawQuestionCatalogResponse,
} from './types';
import './materials-v2.css';

interface TeachingNotice {
  readonly key: string;
  readonly tone: 'success' | 'error';
  readonly text: string;
  readonly linkHref?: string;
  readonly linkLabel?: string;
  readonly sourceConfirm?: { readonly busy: boolean };
}

interface AuthoredResult {
  readonly count: number;
  readonly href: string;
  readonly origin: string | null;
  readonly fromPool: boolean;
  readonly interactive: boolean;
  readonly selectionPlan?: unknown;
}

interface TeachingAuthorizationResult {
  readonly id: string;
  readonly rev: number;
  readonly teachingAuthorized: boolean;
  readonly changed: boolean;
  readonly sourceMaterialAuthorized: boolean;
}

const SOURCE_TEACHING_DENIED = '题目来源未授权教学用途';
const REVALIDATE_COOLDOWN_MS = 30_000;

const MASTERY_TONE: Readonly<Record<NormalizedMasteryState, ChipTone>> = {
  steady: 'sage',
  due: 'amber',
  weak: 'danger',
  unknown: 'neutral',
};

function readTeachingServerMessage(failure: unknown): string | undefined {
  return failure instanceof ApiError && failure.message && failure.message !== `HTTP ${failure.status}`
    ? failure.message
    : undefined;
}

function describeCompoundGaps(gaps: readonly string[]): string {
  if (gaps.includes('question_unavailable')) return '部分小问当前不可读取或未获准教学授权。';
  if (gaps.some(gap => gap === 'draft' || gap === 'needs_verification' || gap === 'restricted')) return '部分小问尚未通过独立验收。';
  if (gaps.includes('duration_unestimated')) return '整组练习时长尚未估算完成。';
  return '题版校验未通过，请刷新后再试。';
}

function makeHaystack(fields: readonly (string | null | undefined)[]): string {
  return fields.filter((field): field is string => Boolean(field)).join(' ').toLowerCase();
}

const StandaloneMemberCard = memo(function StandaloneMemberCard({
  member,
  isBusy,
  isAnyBusy,
  isCited,
  onPractice,
  onCite,
  onNavigate,
}: {
  readonly member: NormalizedArchetypeMember;
  readonly isBusy: boolean;
  readonly isAnyBusy: boolean;
  readonly isCited: boolean;
  readonly onPractice: (actionKey: string, payload: PracticeQuestionPayload) => void;
  readonly onCite: (citeKey: string, payload: CompanionCitationPayload) => void;
  readonly onNavigate?: ((href: string) => void) | undefined;
}) {
  const masteryMeta = MASTERY_META[member.mastery];
  const anchorParts = [member.dateLabel, member.sourceLabel, member.positionLabel].filter(Boolean).join(' · ');
  const actionKey = `standalone:${member.key}`;
  const citeKey = `cite-standalone:${member.key}`;
  const canPractice = member.practiceEligible && Boolean(member.practice || member.questionRef);

  return (
    <SurfaceCard as="article" tone="low" pad="compact" className="mv2-item-card">
      <div className="mv2-card-meta">
        <span className="mv2-anchor-source">{anchorParts}</span>
        <Chip tone={MASTERY_TONE[member.mastery]}>{masteryMeta.label}</Chip>
      </div>
      <h3 className="mv2-item-title">{member.title}</h3>
      <PromptDisclosure prompt={member.prompt} />
      <div className="mv2-item-actions">
        {canPractice && (
          <Button
            variant="tonal"
            size="sm"
            loading={isBusy}
            disabled={isAnyBusy && !isBusy}
            onClick={() =>
              onPractice(actionKey, {
                kind: 'bank-question',
                title: member.title,
                mastery: member.mastery,
                anchorLabel: anchorParts,
                ...(member.prompt ? { prompt: member.prompt } : {}),
                ...(member.practice ? { practice: member.practice } : {}),
                ...(member.questionRef ? { sourceRef: member.questionRef } : {}),
              })
            }
          >
            {isBusy ? '正在开练…' : '单题开练'}
          </Button>
        )}
        <Button
          variant="text"
          size="sm"
          icon={<CiteIcon />}
          onClick={() =>
            onCite(citeKey, {
              kind: 'question',
              title: member.title,
              sourceLabel: anchorParts,
              mastery: member.mastery,
              ...(member.prompt ? { prompt: member.prompt } : {}),
              ...(member.questionRef ? { questionRef: member.questionRef } : {}),
            })
          }
        >
          {isCited ? '已引用' : '引用到同伴'}
        </Button>
        <ViewProvenanceLink id={member.questionRef?.id} onNavigate={onNavigate} />
      </div>
    </SurfaceCard>
  );
});

const FlatQuestionCard = memo(function FlatQuestionCard({
  question,
  isBusy,
  isAnyBusy,
  isCited,
  teachingBusy,
  notice,
  onPractice,
  onCite,
  onAuthorizeTeaching,
  onConfirmSourceTeaching,
  onNavigate,
}: {
  readonly question: NormalizedBankQuestion;
  readonly isBusy: boolean;
  readonly isAnyBusy: boolean;
  readonly isCited: boolean;
  readonly teachingBusy: boolean;
  readonly notice: TeachingNotice | null;
  readonly onPractice: (actionKey: string, payload: PracticeQuestionPayload) => void;
  readonly onCite: (citeKey: string, payload: CompanionCitationPayload) => void;
  readonly onAuthorizeTeaching: (question: NormalizedBankQuestion) => void;
  readonly onConfirmSourceTeaching: (question: NormalizedBankQuestion) => void;
  readonly onNavigate?: ((href: string) => void) | undefined;
}) {
  const actionKey = `bank:${question.key}`;
  const citeKey = `cite-bank:${question.key}`;
  const masteryMeta = question.mastery ? MASTERY_META[question.mastery] : null;
  const authorizing = teachingBusy && notice === null;
  const confirming = teachingBusy && notice?.sourceConfirm?.busy === true;
  const metaLabel = [question.dateLabel, question.sourceLabel].filter(Boolean).join(' · ');
  const compound = question.compound && question.compound.partCount > 0 ? question.compound : undefined;

  return (
    <SurfaceCard as="article" tone="low" pad="compact" className="mv2-item-card">
      <div className="mv2-card-meta">
        {metaLabel && <span className="mv2-anchor-source">{metaLabel}</span>}
        {!question.teachingAuthorized ? (
          <Chip tone="neutral">仅保存</Chip>
        ) : masteryMeta ? (
          <Chip tone={MASTERY_TONE[question.mastery!]}>{masteryMeta.label}</Chip>
        ) : (
          <Chip tone={question.canPractice ? 'sage' : 'neutral'}>{question.statusLabel}</Chip>
        )}
        {compound && <Chip tone="info">复合大题 · {compound.partCount} 小问</Chip>}
      </div>
      <h3 className="mv2-item-title">{question.title}</h3>
      {compound && question.summary && <p className="mv2-compound-summary">{question.summary}</p>}
      <PromptDisclosure prompt={question.prompt} structure={question.structure} summary={question.summary} />
      <div className="mv2-item-actions">
        {question.teachingAuthorized ? (
          compound ? (
            <>
              <Button
                variant="tonal"
                size="sm"
                loading={isBusy}
                disabled={(isAnyBusy && !isBusy) || compound.practiceRefs.length === 0}
                onClick={() =>
                  onPractice(actionKey, {
                    kind: 'bank-compound',
                    title: question.title,
                    prompt: question.prompt,
                    questionRefs: compound.practiceRefs,
                    ...(question.mastery ? { mastery: question.mastery } : {}),
                    ...(question.sourceLabel ? { anchorLabel: question.sourceLabel } : {}),
                  })
                }
              >
                {isBusy ? '正在开卷…' : compound.practiceRefs.length
                  ? `题组开练 ${compound.practiceRefs.length}/${compound.partCount}`
                  : '小问待验收'}
              </Button>
            </>
          ) : question.canPractice && (
            <Button
              variant="tonal"
              size="sm"
              loading={isBusy}
              disabled={isAnyBusy && !isBusy}
              onClick={() =>
                onPractice(actionKey, {
                  kind: 'bank-question',
                  title: question.title,
                  prompt: question.prompt,
                  sourceRef: question.sourceRef,
                  ...(question.mastery ? { mastery: question.mastery } : {}),
                  ...(question.sourceLabel ? { anchorLabel: question.sourceLabel } : {}),
                })
              }
            >
              {isBusy ? '正在开练…' : '单题开练'}
            </Button>
          )
        ) : (
          <Button
            variant="tonal"
            size="sm"
            loading={authorizing || confirming}
            onClick={() => onAuthorizeTeaching(question)}
          >
            {authorizing ? '正在授权…' : '允许用于出题与练习'}
          </Button>
        )}
        <Button
          variant="text"
          size="sm"
          icon={<CiteIcon />}
          onClick={() =>
            onCite(citeKey, {
              kind: 'question',
              title: question.title,
              prompt: question.prompt,
              questionRef: question.sourceRef,
              ...(question.sourceLabel ? { sourceLabel: question.sourceLabel } : {}),
              ...(question.mastery ? { mastery: question.mastery } : {}),
            })
          }
        >
          {isCited ? '已引用' : '引用到同伴'}
        </Button>
        <ViewProvenanceLink id={question.sourceRef.id} onNavigate={onNavigate} />
      </div>
      {notice && (
        <Banner tone={notice.tone === 'success' ? 'sage' : 'danger'}>
          <p className="mv2-inline-notice-text">
            {notice.text}
            {notice.linkHref && (
              <>
                {' '}
                <a className="mv2-inline-notice-link" href={notice.linkHref}>{notice.linkLabel ?? '查看'}</a>
              </>
            )}
          </p>
          {notice.sourceConfirm && !question.teachingAuthorized && (
            <div className="mv2-source-confirm">
              <p className="mv2-source-confirm-note">
                确认后会同时开放对应来源原件的教学授权，原件会与本题一起用于出题与练习。
              </p>
              <Button
                variant="tonal"
                size="sm"
                loading={notice.sourceConfirm.busy}
                onClick={() => onConfirmSourceTeaching(question)}
              >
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
  mistake,
  isBusy,
  isAnyBusy,
  isCited,
  onPractice,
  onCite,
  onNavigate,
}: {
  readonly mistake: NormalizedMistakeItem;
  readonly isBusy: boolean;
  readonly isAnyBusy: boolean;
  readonly isCited: boolean;
  readonly onPractice: (actionKey: string, payload: PracticeQuestionPayload) => void;
  readonly onCite: (citeKey: string, payload: CompanionCitationPayload) => void;
  readonly onNavigate?: ((href: string) => void) | undefined;
}) {
  const actionKey = `mistake:${mistake.key}`;
  const citeKey = `cite-mistake:${mistake.key}`;
  const metaLabel = [mistake.occurredAt, mistake.title].filter(Boolean).join(' · ');

  return (
    <SurfaceCard as="article" tone="low" pad="compact" className="mv2-item-card mv2-mistake-card">
      <div className="mv2-card-meta">
        <span className="mv2-anchor-source">{metaLabel}</span>
        <Chip tone="danger">错题</Chip>
        {mistake.recurringCount !== null && <Chip tone="amber">同类 ×{mistake.recurringCount}</Chip>}
      </div>

      <div className="mv2-mistake-prompt">
        <Message text={mistake.prompt} />
      </div>

      {mistake.answer && (
        <div className="mv2-mistake-answer">
          <span>上次作答</span>
          <div className="mv2-mistake-answer-body">
            <Message text={mistake.answer} />
          </div>
        </div>
      )}

      {(mistake.expected || mistake.explanation) && (
        <Disclosure variant="card" lazy className="mv2-prompt-details" summary="看参考答案与解析">
          <div className="mv2-prompt-body">
            {mistake.expected && (
              <div className="mv2-expected-answer">
                <Message text={mistake.expected} />
              </div>
            )}
            {mistake.explanation && <Message text={mistake.explanation} />}
          </div>
        </Disclosure>
      )}

      <div className="mv2-item-actions">
        <Button
          variant="tonal"
          size="sm"
          loading={isBusy}
          disabled={isAnyBusy && !isBusy}
          onClick={() =>
            onPractice(actionKey, {
              kind: 'mistake-retry',
              title: mistake.title,
              prompt: mistake.prompt,
              paperId: mistake.paperId,
              questionId: mistake.questionId,
              anchorLabel: mistake.title,
              ...(mistake.sourceRef ? { sourceRef: mistake.sourceRef } : {}),
            })
          }
        >
          {isBusy ? '正在打开…' : '回原卷重做'}
        </Button>
        <Button
          variant="text"
          size="sm"
          icon={<CiteIcon />}
          onClick={() =>
            onCite(citeKey, {
              kind: 'mistake',
              title: mistake.title,
              prompt: mistake.prompt,
              sourceLabel: mistake.title,
              lastAnswer: mistake.answer,
              expected: mistake.expected,
              paperId: mistake.paperId,
              ...(mistake.sourceRef ? { questionRef: mistake.sourceRef } : {}),
            })
          }
        >
          {isCited ? '已引用' : '引用到同伴'}
        </Button>
        <ViewProvenanceLink id={mistake.sourceRef?.id} onNavigate={onNavigate} />
      </div>
    </SurfaceCard>
  );
});

export function QuestionBankTab({
  questions: providedQuestions,
  mistakes: providedMistakes,
  folding: providedFolding,
  foldingEndpoint,
  loading: externalLoading,
  error: externalError,
  defaultFoldByArchetype = true,
  defaultMistakesOnly = false,
  onPracticeQuestion,
  onCiteToCompanion,
  onNavigate,
  headerAction,
}: QuestionBankTabProps) {
  const watermark = useDraftWatermark();
  const [foldByArchetype, setFoldByArchetype] = useState(defaultFoldByArchetype);
  const [mistakesOnly, setMistakesOnly] = useState(defaultMistakesOnly);
  const [searchText, setSearchText] = useState('');
  const deferredSearch = useDeferredValue(searchText);
  const [catalogState, setCatalogState] = useState<{
    catalog?: RawQuestionCatalogResponse;
    folding?: RawArchetypeFoldingPayload;
    mistakes?: readonly RawMistakeEntry[];
    loading: boolean;
    error: string | null;
  }>({ loading: false, error: null });
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [citedKey, setCitedKey] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [teachingBusyKey, setTeachingBusyKey] = useState<string | null>(null);
  const [teachingNotice, setTeachingNotice] = useState<TeachingNotice | null>(null);
  const [authorSheetOpen, setAuthorSheetOpen] = useState(false);
  const [authoring, setAuthoring] = useState<{ busy: boolean; error: AuthoringUiError | null; result: AuthoredResult | null }>({
    busy: false,
    error: null,
    result: null,
  });
  const [authorFormat, setAuthorFormat] = useQuestionFormat();
  const [bgAuthorJob, setBgAuthorJob] = useState<DurableJobRecord<AuthorQuestionsResponse> | null>(null);

  const citeTimerRef = useRef<number | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const lastLoadedRef = useRef(0);
  const authoringBusyRef = useRef(false);
  const practiceBusyRef = useRef(false);
  const teachingBusyRef = useRef(false);

  const shouldFetchQuestions = providedQuestions === undefined;
  const shouldFetchMistakes = providedMistakes === undefined;
  const shouldFetchFoldingEndpoint = providedFolding === undefined && Boolean(foldingEndpoint);

  const reload = useCallback(
    async (silent = false) => {
      if (!shouldFetchQuestions && !shouldFetchMistakes && !shouldFetchFoldingEndpoint) return;
      requestRef.current?.abort();
      const controller = new AbortController();
      requestRef.current = controller;
      if (!silent) setCatalogState(prev => ({ ...prev, loading: true, error: null }));

      let nextCatalog: RawQuestionCatalogResponse | undefined;
      let nextMistakes: readonly RawMistakeEntry[] | undefined;
      let nextFolding: RawArchetypeFoldingPayload | undefined;
      let failedPrimary = false;

      try {
        const tasks: Promise<void>[] = [];
        if (shouldFetchQuestions) {
          tasks.push(
            api<RawQuestionCatalogResponse>('/iqdb/questions', { signal: controller.signal })
              .then(result => { nextCatalog = result; })
              .catch(() => { if (!controller.signal.aborted) failedPrimary = true; }),
          );
        }
        if (shouldFetchMistakes) {
          tasks.push(
            api<RawMistakeEntry[]>('/review', { signal: controller.signal, cache: 'no-store' })
              .then(result => { nextMistakes = result; })
              .catch(() => { nextMistakes = []; }),
          );
        }
        if (shouldFetchFoldingEndpoint && foldingEndpoint) {
          tasks.push(
            api<RawArchetypeFoldingPayload>(foldingEndpoint, { signal: controller.signal })
              .then(result => { nextFolding = result; })
              .catch(() => { nextFolding = undefined; }),
          );
        }
        await Promise.all(tasks);
        if (!controller.signal.aborted) {
          lastLoadedRef.current = Date.now();
          setCatalogState(prev => ({
            ...(nextCatalog !== undefined ? { catalog: nextCatalog } : prev.catalog ? { catalog: prev.catalog } : {}),
            ...(nextMistakes !== undefined ? { mistakes: nextMistakes } : prev.mistakes ? { mistakes: prev.mistakes } : {}),
            ...(shouldFetchFoldingEndpoint ? (nextFolding ? { folding: nextFolding } : {}) : prev.folding ? { folding: prev.folding } : {}),
            loading: false,
            error: failedPrimary ? '暂时无法读取题库内容，请稍后重试。' : null,
          }));
        }
      } catch {
        if (!controller.signal.aborted) {
          setCatalogState(prev => ({ ...prev, loading: false, error: '暂时无法读取题库内容，请稍后重试。' }));
        }
      }
    },
    [foldingEndpoint, shouldFetchFoldingEndpoint, shouldFetchMistakes, shouldFetchQuestions],
  );

  useEffect(() => {
    void reload(false);
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastLoadedRef.current > REVALIDATE_COOLDOWN_MS) {
        void reload(true);
      }
    };
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) void reload(true); };
    const onDeletion = () => { void reload(true); };
    const onStorage = (event: StorageEvent) => { if (event.key === latestKey) void reload(true); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener(latestKey, onDeletion);
    window.addEventListener('storage', onStorage);
    return () => {
      requestRef.current?.abort();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener(latestKey, onDeletion);
      window.removeEventListener('storage', onStorage);
    };
  }, [reload]);

  useEffect(() => () => {
    if (citeTimerRef.current !== null) window.clearTimeout(citeTimerRef.current);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    listDurableJobs<AuthorQuestionsResponse>('iqdb_author', 'running', 1, controller.signal)
      .then(jobs => {
        if (controller.signal.aborted) return;
        const active = jobs[0];
        if (!active) return;
        setBgAuthorJob(active);
        return subscribeDurableJobEvents<AuthorQuestionsResponse>(active.id, undefined, controller.signal, 0)
          .then(result => {
            if (controller.signal.aborted) return;
            setBgAuthorJob(null);
            const count = result?.questions?.length ?? 0;
            setActionNotice(count > 0 ? `后台出题已完成，已补充 ${count} 道题目并刷新题库。` : '后台出题已完成，已刷新题库。');
            void reload(true);
          })
          .catch(() => {
            if (!controller.signal.aborted) setBgAuthorJob(null);
          });
      })
      .catch(() => {});
    return () => { controller.abort(); };
  }, [reload]);

  const rawQuestions: readonly RawBankQuestion[] = providedQuestions ?? catalogState.catalog?.questions ?? [];
  const rawMistakes: readonly RawMistakeEntry[] = providedMistakes ?? catalogState.mistakes ?? [];
  const rawFolding: RawArchetypeFoldingPayload | null | undefined =
    providedFolding !== undefined ? providedFolding : (catalogState.folding ?? extractFoldingPayload(catalogState.catalog));

  const questions = useMemo(() => normalizeBankQuestions(rawQuestions), [rawQuestions]);
  const mistakes = useMemo(() => normalizeMistakeItems(rawMistakes), [rawMistakes]);
  const compoundByKey = useMemo(() => new Map(questions.filter(q => q.compound).map(q => [q.key, q])), [questions]);
  const foldingResult = useMemo(() => normalizeArchetypeFolding(rawFolding, questions, mistakes), [rawFolding, questions, mistakes]);

  const query = deferredSearch.trim().toLowerCase();

  const indexedClusters = useMemo(
    () =>
      foldingResult.clusters.map(cluster => ({
        cluster,
        haystack: makeHaystack([
          cluster.title,
          ...cluster.variationDimensions,
          ...cluster.members.flatMap(m => [m.title, m.sourceLabel, m.dateLabel, m.prompt]),
        ]),
      })),
    [foldingResult.clusters],
  );
  const indexedStandalone = useMemo(
    () => foldingResult.standaloneQuestions.map(m => ({ m, haystack: makeHaystack([m.title, m.sourceLabel, m.dateLabel, m.prompt]) })),
    [foldingResult.standaloneQuestions],
  );
  const indexedQuestions = useMemo(
    () => questions.map(q => ({ q, haystack: makeHaystack([q.title, q.prompt, q.sourceLabel, q.dateLabel]) })),
    [questions],
  );
  const indexedMistakes = useMemo(
    () => mistakes.map(m => ({ m, haystack: makeHaystack([m.title, m.prompt, m.answer, m.expected, m.explanation]) })),
    [mistakes],
  );

  const visibleClusters = useMemo(() => {
    const base = mistakesOnly ? filterClustersForMistakes(foldingResult.clusters) : foldingResult.clusters;
    if (!query) return base;
    const allowed = new Set(base.map(c => c.key));
    return indexedClusters.filter(({ cluster, haystack }) => allowed.has(cluster.key) && haystack.includes(query)).map(x => x.cluster);
  }, [foldingResult.clusters, indexedClusters, mistakesOnly, query]);

  const visibleStandalone = useMemo(() => {
    return indexedStandalone
      .filter(({ m, haystack }) => (!mistakesOnly || m.isMistake || m.mastery === 'weak' || m.mastery === 'due') && (!query || haystack.includes(query)))
      .map(x => x.m);
  }, [indexedStandalone, mistakesOnly, query]);

  const visibleQuestions = useMemo(
    () => (query ? indexedQuestions.filter(x => x.haystack.includes(query)).map(x => x.q) : questions),
    [indexedQuestions, query, questions],
  );

  const visibleMistakes = useMemo(
    () => (query ? indexedMistakes.filter(x => x.haystack.includes(query)).map(x => x.m) : mistakes),
    [indexedMistakes, mistakes, query],
  );

  const unclusteredMistakes = useMemo(() => {
    if (!foldByArchetype || !mistakesOnly || foldingResult.status !== 'ready') return [];
    const covered = new Set<string>();
    for (const cluster of foldingResult.clusters) {
      for (const member of cluster.members) {
        if (member.mistakeEntry) covered.add(member.mistakeEntry.key);
      }
    }
    return visibleMistakes.filter(m => !covered.has(m.key));
  }, [foldByArchetype, foldingResult.clusters, foldingResult.status, mistakesOnly, visibleMistakes]);

  const navigateTo = useCallback((href: string) => navigateHref(href, onNavigate), [onNavigate]);

  const authorGapQuestions = async () => {
    if (authoring.busy || authoringBusyRef.current) return;
    authoringBusyRef.current = true;
    setAuthoring({ busy: true, error: null, result: null });
    try {
      const result = await authorIqdbQuestions({ requestId: requestId(), mode: 'concept_gap', count: 2, issuePaper: false, format: authorFormat });
      if (!result.questions.length) throw new Error('出题回执没有返回新题，请稍后重试。');
      setAuthoring({
        busy: false,
        error: null,
        result: {
          count: result.questions.length,
          href: result.questions[0]!.href,
          origin: describeAuthoringOrigin(result),
          fromPool: result.source === 'variant_pool',
          interactive: result.questions.some(q => q.format === 'interactive'),
          ...(result.selectionPlan ? { selectionPlan: result.selectionPlan } : {}),
        },
      });
      void reload(true);
    } catch (failure) {
      setAuthoring({ busy: false, error: describeAuthoringError(failure), result: null });
    } finally {
      authoringBusyRef.current = false;
    }
  };

  const handlePractice = useCallback(
    async (actionKey: string, payload: PracticeQuestionPayload) => {
      if (practiceBusyRef.current) return;
      setActionNotice(null);
      if (onPracticeQuestion) {
        practiceBusyRef.current = true;
        setBusyActionKey(actionKey);
        try {
          await onPracticeQuestion(payload);
        } catch (failure) {
          setActionNotice(failure instanceof Error ? failure.message : '暂时未能进入作答，请重试。');
        } finally {
          practiceBusyRef.current = false;
          setBusyActionKey(null);
        }
        return;
      }
      if (payload.kind === 'mistake-retry' && payload.paperId) {
        navigateTo(paperPracticePath(payload.paperId));
        return;
      }
      if (payload.kind === 'bank-compound') {
        const refs = payload.questionRefs ?? [];
        if (!refs.length) {
          setActionNotice('这道复合大题的小问尚未全部通过独立验收，暂不能整组开练。');
          return;
        }
        if (!watermark.ready) {
          setActionNotice('正在同步当前学习状态，请稍后再试。');
          return;
        }
        practiceBusyRef.current = true;
        setBusyActionKey(actionKey);
        try {
          const proposal = await api<{ proposalId: string; questionRefs: readonly { id: string; rev: number }[]; next: string; gaps: readonly string[] }>(
            '/iqdb/proposals',
            { method: 'POST', body: { requestId: submissionId(), need: payload.title || '复合大题', durationMinutes: Math.max(5, refs.length * 5), coverage: [], questionRefs: refs } },
          );
          if (proposal.next !== 'issue' || !proposal.questionRefs?.length) {
            setActionNotice(`暂不能整组开练：${describeCompoundGaps(proposal.gaps)}`);
            return;
          }
          const receipt = await api<{ id: string }>('/iqdb/papers', {
            method: 'POST',
            body: { requestId: submissionId(), proposalId: proposal.proposalId },
          });
          navigateTo(`/papers/${encodeURIComponent(receipt.id)}`);
        } catch (failure) {
          setActionNotice(failure instanceof ApiError ? failure.message : '暂时未能开卷，请重试。');
        } finally {
          practiceBusyRef.current = false;
          setBusyActionKey(null);
        }
        return;
      }
      if (!payload.sourceRef) {
        setActionNotice('当前题目暂未绑定可直接开练的试卷入口。');
        return;
      }
      if (!watermark.ready) {
        setActionNotice('正在同步当前学习状态，请稍后再试。');
        return;
      }
      practiceBusyRef.current = true;
      setBusyActionKey(actionKey);
      try {
        const receipt = await api<{ id: string }>('/iqdb/papers', {
          method: 'POST',
          body: { requestId: submissionId(), sourceRef: payload.sourceRef },
        });
        navigateTo(`/papers/${encodeURIComponent(receipt.id)}`);
      } catch (failure) {
        setActionNotice(failure instanceof ApiError ? failure.message : '暂时未能开卷，请重试。');
      } finally {
        practiceBusyRef.current = false;
        setBusyActionKey(null);
      }
    },
    [navigateTo, onPracticeQuestion, watermark.ready],
  );

  const handleCite = useCallback(
    async (citeKey: string, payload: CompanionCitationPayload) => {
      setActionNotice(null);
      if (onCiteToCompanion) {
        try {
          await onCiteToCompanion(payload);
          setCitedKey(citeKey);
          setActionNotice(`已将「${payload.title}」引用到学习同伴。`);
          if (citeTimerRef.current !== null) window.clearTimeout(citeTimerRef.current);
          citeTimerRef.current = window.setTimeout(() => setCitedKey(null), 2400);
        } catch (failure) {
          setActionNotice(failure instanceof Error ? failure.message : '暂时未能引用到学习同伴。');
        }
        return;
      }
      navigateTo('/companion');
    },
    [navigateTo, onCiteToCompanion],
  );

  const handleAuthorizeTeaching = useCallback(
    async (question: NormalizedBankQuestion) => {
      if (teachingBusyRef.current) return;
      const teachingKey = `teaching:${question.sourceRef.id}`;
      teachingBusyRef.current = true;
      setTeachingBusyKey(teachingKey);
      setTeachingNotice(null);
      try {
        const result = await api<TeachingAuthorizationResult>(
          `/iqdb/questions/${encodeURIComponent(question.sourceRef.id)}/teaching`,
          { method: 'PUT', body: { requestId: requestId(), expectedRev: question.sourceRef.rev, allowed: true } },
        );
        setTeachingNotice({
          key: teachingKey,
          tone: 'success',
          text: result.changed ? '已允许用于出题与练习' : '该题已处于已授权状态',
        });
        void reload(true);
      } catch (failure) {
        const serverMessage = readTeachingServerMessage(failure);
        const text =
          serverMessage ??
          (failure instanceof ApiError && failure.status === 409 ? '记录状态已更新，正在刷新…' : '暂时未能更新教学授权，请稍后重试。');
        let link: { linkHref: string; linkLabel: string } | undefined;
        const sourceDenied =
          failure instanceof ApiError && failure.status === 409 && serverMessage?.includes(SOURCE_TEACHING_DENIED);
        if (sourceDenied) {
          try {
            const workspace = await api<{ materials?: { id?: string; title?: string }[] }>('/workspace');
            const sourceTitle = (question.sourceLabel ?? question.title ?? '').replace(/\s*第\s*\d+\s*题\s*$/, '').trim();
            const candidates = (workspace.materials ?? []).filter(
              (m): m is { id: string; title: string } =>
                typeof m.id === 'string' && typeof m.title === 'string' && m.title === sourceTitle,
            );
            const material = candidates.length === 1 ? candidates[0] : undefined;
            link = material
              ? { linkHref: `/materials/saved/${encodeURIComponent(material.id)}`, linkLabel: '去原件页开放教学权限' }
              : { linkHref: '/materials?tab=originals', linkLabel: '去原件页开放教学权限' };
          } catch {
            link = { linkHref: '/materials?tab=originals', linkLabel: '去原件页开放教学权限' };
          }
        }
        setTeachingNotice({
          key: teachingKey,
          tone: 'error',
          text,
          ...(link ?? {}),
          ...(sourceDenied ? { sourceConfirm: { busy: false } } : {}),
        });
        if (failure instanceof ApiError && failure.status === 409) void reload(true);
      } finally {
        teachingBusyRef.current = false;
        setTeachingBusyKey(null);
      }
    },
    [reload],
  );

  const handleConfirmSourceTeaching = useCallback(
    async (question: NormalizedBankQuestion) => {
      if (teachingBusyRef.current) return;
      const teachingKey = `teaching:${question.sourceRef.id}`;
      teachingBusyRef.current = true;
      setTeachingBusyKey(teachingKey);
      setTeachingNotice(prev => (prev && prev.key === teachingKey ? { ...prev, sourceConfirm: { busy: true } } : prev));
      try {
        const catalog = await api<RawQuestionCatalogResponse>('/iqdb/questions', { cache: 'no-store' });
        const latest = normalizeBankQuestions(catalog.questions).find(item => item.sourceRef.id === question.sourceRef.id);
        if (!latest) {
          setTeachingNotice({ key: teachingKey, tone: 'error', text: '暂时找不到这道题的最新记录，请刷新后再试。' });
          void reload(true);
          return;
        }
        const result = await api<TeachingAuthorizationResult>(
          `/iqdb/questions/${encodeURIComponent(latest.sourceRef.id)}/teaching`,
          { method: 'PUT', body: { requestId: requestId(), expectedRev: latest.sourceRef.rev, allowed: true, includeSourceMaterial: true } },
        );
        setTeachingNotice({
          key: teachingKey,
          tone: 'success',
          text: result.sourceMaterialAuthorized === true ? '已同时开放来源原件与本题，可用于出题与练习' : '已允许用于出题与练习',
        });
        void reload(true);
      } catch (failure) {
        const serverMessage = readTeachingServerMessage(failure);
        const text =
          serverMessage ??
          (failure instanceof ApiError && failure.status === 409 ? '记录状态已更新，正在刷新…' : '暂时未能同时开放来源原件与本题，请稍后重试。');
        const canRetry =
          failure instanceof ApiError &&
          failure.status === 409 &&
          serverMessage !== undefined &&
          !serverMessage.includes('版本') &&
          !serverMessage.includes('请求标识');
        setTeachingNotice({ key: teachingKey, tone: 'error', text, ...(canRetry ? { sourceConfirm: { busy: false } } : {}) });
        if (failure instanceof ApiError && failure.status === 409) void reload(true);
      } finally {
        teachingBusyRef.current = false;
        setTeachingBusyKey(null);
      }
    },
    [reload],
  );

  const isLoading = externalLoading ?? catalogState.loading;
  const activeError = externalError ?? catalogState.error;
  const showFoldingToggle = foldingResult.status === 'ready';
  const showFoldedView = foldByArchetype && showFoldingToggle;
  const viewValue = showFoldedView ? 'clusters' : 'flat';

  function renderBankCard(question: NormalizedBankQuestion) {
    const tKey = `teaching:${question.sourceRef.id}`;
    return (
      <FlatQuestionCard
        key={question.key}
        question={question}
        isBusy={busyActionKey === `bank:${question.key}`}
        isAnyBusy={busyActionKey !== null}
        isCited={citedKey === `cite-bank:${question.key}`}
        teachingBusy={teachingBusyKey === tKey}
        notice={teachingNotice && teachingNotice.key === tKey ? teachingNotice : null}
        onPractice={handlePractice}
        onCite={handleCite}
        onAuthorizeTeaching={handleAuthorizeTeaching}
        onConfirmSourceTeaching={handleConfirmSourceTeaching}
        onNavigate={onNavigate}
      />
    );
  }

  return (
    <section className="mv2-bank" aria-label="题库与错题">
      <div className="mv2-bank-toolbar">
        {showFoldingToggle && (
          <ConnectedGroup
            size="sm"
            ariaLabel="题库视图切换"
            value={viewValue}
            onChange={next => setFoldByArchetype(next === 'clusters')}
            options={[
              { value: 'clusters', label: '按母题' },
              { value: 'flat', label: '全部题' },
            ]}
          />
        )}

        <Chip
          selected={mistakesOnly}
          tone={mistakesOnly ? 'danger' : 'neutral'}
          onClick={() => setMistakesOnly(prev => !prev)}
        >
          只看错题{mistakes.length > 0 ? ` (${mistakes.length})` : ''}
        </Chip>

        <label className="mv2-search">
          <Icon name="search" />
          <input
            type="search"
            aria-label="搜索题库与错题"
            value={searchText}
            onChange={event => setSearchText(event.target.value)}
            placeholder="搜索母题、题目或来源…"
          />
          {searchText && (
            <button type="button" className="mv2-search-clear" aria-label="清除搜索词" onClick={() => setSearchText('')}>
              <Icon name="close" />
            </button>
          )}
        </label>

        {headerAction && <div className="mv2-toolbar-extra">{headerAction}</div>}

        <Button
          variant="tonal"
          size="sm"
          icon={<Icon name="plus" />}
          onClick={() => setAuthorSheetOpen(true)}
        >
          AI 补题
        </Button>
      </div>

      {bgAuthorJob && !authoring.busy && (
        <Banner tone="info">
          后台正在生成概念补缺题，完成后会自动刷新题库…
        </Banner>
      )}

      {actionNotice && (
        <Banner tone="sage" onDismiss={() => setActionNotice(null)}>
          {actionNotice}
        </Banner>
      )}

      {activeError && (
        <Banner
          tone="danger"
          action={
            shouldFetchQuestions ? (
              <Button variant="text" size="sm" onClick={() => void reload(false)}>
                重试
              </Button>
            ) : undefined
          }
        >
          {activeError}
        </Banner>
      )}

      {!showFoldedView && foldingResult.conflicts.length > 0 && (
        <ArchetypeClustersPanel clusters={[]} conflicts={foldingResult.conflicts} showSummaryHeader={false} emptyMode="hidden" />
      )}

      {isLoading && !questions.length && !mistakes.length && foldingResult.clusters.length === 0 ? (
        <SurfaceCard tone="low" pad="comfortable">
          <LoadingIndicator label="正在整理题库与错题…" />
        </SurfaceCard>
      ) : showFoldedView ? (
        <div className="mv2-stack">
          <ArchetypeClustersPanel
            clusters={visibleClusters}
            conflicts={foldingResult.conflicts}
            mistakesOnly={mistakesOnly}
            busyActionKey={busyActionKey}
            citedKey={citedKey}
            onPractice={handlePractice}
            onCite={handleCite}
            onNavigate={onNavigate}
            emptyMode="card"
            emptyTitle={query ? '没有匹配的母题簇' : mistakesOnly ? '当前母题簇中没有待固或错题' : '还没有母题归簇'}
            emptyDescription={
              query
                ? '试试换一个关键词，或清空搜索查看全部母题。'
                : mistakesOnly
                  ? '已稳母题已收起；你可以关闭「只看错题」浏览全部归簇。'
                  : '导入更多练习卷后，同源变式会自动收束到母题卡片中。'
            }
          />

          {visibleStandalone.length > 0 && (
            <section className="mv2-subsection" aria-label="未归入母题的题目">
              <h3 className="mv2-subsection-title">未归入母题的题目（{visibleStandalone.length}）</h3>
              <div className="mv2-card-grid">
                {visibleStandalone.map(member => {
                  const compound = compoundByKey.get(member.key);
                  if (compound) return renderBankCard(compound);
                  return (
                    <StandaloneMemberCard
                      key={member.key}
                      member={member}
                      isBusy={busyActionKey === `standalone:${member.key}`}
                      isAnyBusy={busyActionKey !== null}
                      isCited={citedKey === `cite-standalone:${member.key}`}
                      onPractice={handlePractice}
                      onCite={handleCite}
                      onNavigate={onNavigate}
                    />
                  );
                })}
              </div>
            </section>
          )}

          {unclusteredMistakes.length > 0 && (
            <section className="mv2-subsection" aria-label="其他待回看错题">
              <h3 className="mv2-subsection-title">其他待回看错题（{unclusteredMistakes.length}）</h3>
              <div className="mv2-card-grid">
                {unclusteredMistakes.map(mistake => (
                  <MistakeCard
                    key={mistake.key}
                    mistake={mistake}
                    isBusy={busyActionKey === `mistake:${mistake.key}`}
                    isAnyBusy={busyActionKey !== null}
                    isCited={citedKey === `cite-mistake:${mistake.key}`}
                    onPractice={handlePractice}
                    onCite={handleCite}
                    onNavigate={onNavigate}
                  />
                ))}
              </div>
            </section>
          )}
        </div>
      ) : mistakesOnly ? (
        visibleMistakes.length > 0 ? (
          <div className="mv2-card-grid">
            {visibleMistakes.map(mistake => (
              <MistakeCard
                key={mistake.key}
                mistake={mistake}
                isBusy={busyActionKey === `mistake:${mistake.key}`}
                isAnyBusy={busyActionKey !== null}
                isCited={citedKey === `cite-mistake:${mistake.key}`}
                onPractice={handlePractice}
                onCite={handleCite}
                onNavigate={onNavigate}
              />
            ))}
          </div>
        ) : (
          <EmptyState
            title={query ? '没有匹配的错题' : '还没有待回看的错题'}
            description={
              query
                ? '可以调整搜索词，或关闭「只看错题」查看全部题库。'
                : '练习中答错的题目会自动收在这里，随时可回原卷重做或引用给同伴一起分析。'
            }
          />
        )
      ) : visibleQuestions.length > 0 ? (
        <div className="mv2-card-grid">
          {visibleQuestions.map(renderBankCard)}
        </div>
      ) : (
        <EmptyState
          title={query ? '没有匹配的题目' : '暂时没有获准用于学习的题目'}
          description={
            query
              ? '试试清空搜索框，或切换到「只看错题」查看历史错题。'
              : '导入试卷或交入学习材料后，题目会出现在这里。'
          }
          action={
            !query ? (
              <Button variant="tonal" size="sm" icon={<Icon name="plus" />} onClick={() => navigateTo('/intake')}>
                交入材料
              </Button>
            ) : undefined
          }
        />
      )}

      <SideSheet
        open={authorSheetOpen}
        onClose={() => setAuthorSheetOpen(false)}
        title="AI 生成概念补缺题"
        subtitle="针对薄弱概念自动补出 2 道针对性练习题并并入题库"
        mobileMode="bottom-sheet"
      >
        <div className="mv2-author-sheet">
          <div className="mv2-author-field">
            <span className="mv2-author-label">出题作答形态</span>
            <QuestionFormatPicker value={authorFormat} onChange={setAuthorFormat} disabled={authoring.busy} />
          </div>
          <Button
            variant="filled"
            loading={authoring.busy}
            icon={<Icon name="plus" />}
            onClick={() => void authorGapQuestions()}
          >
            {authoring.busy ? '正在生成 2 道补缺题…' : '立即生成概念补缺题'}
          </Button>
          {authoring.error && (
            <AuthoringFeedback error={authoring.error} className="m3-banner" linkClassName="mv2-inline-notice-link" onNavigate={onNavigate} />
          )}
          {authoring.result && (
            <Banner
              tone="sage"
              action={
                <Button variant="tonal" size="sm" href={authoring.result.href} onNavigate={onNavigate}>
                  打开首题溯源
                </Button>
              }
            >
              {authoring.result.origin ? `${authoring.result.origin} · ` : ''}
              {authoring.result.fromPool
                ? `已调出 ${authoring.result.count} 道概念补缺题并刷新题库。`
                : `已生成 ${authoring.result.count} 道概念补缺题并刷新题库。`}
              {authoring.result.interactive ? '（含交互画板题）' : ''}
            </Banner>
          )}
          {authoring.result?.selectionPlan ? (
            <SelectionPlanPanel source={authoring.result.selectionPlan} onNavigate={onNavigate} />
          ) : null}
        </div>
      </SideSheet>
    </section>
  );
}

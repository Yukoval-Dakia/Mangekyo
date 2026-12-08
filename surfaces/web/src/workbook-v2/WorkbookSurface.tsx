import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { deletedSubmission, formatLearnerError, requestId, submissionId, type Settings } from '../api.ts';
import { observedDeletionWatermark, subscribeDeletionWatermark } from '../deletion-watermark.ts';
import { useDraftWatermark } from '../draft-watermark.tsx';
import { forTask, selectedRoute } from '../model-route.ts';
import { Banner, Button, Disclosure, EmptyState, LoadingIndicator } from '../ui';
import { ErrorBoundary } from '../ui/ErrorBoundary';
import { isImeComposing } from '../ui/ime';
import { QuestionPresentation, useWorkbookPresentation } from '../workbook-presentation.tsx';
import type { Resource } from '../workspace.tsx';
import { ApiError, assessRubric, loadPaper, loadPreSubmitPitfalls, loadReviewActions, markCorrected } from './api.ts';
import { WorkbookBacktraceReview } from './DualBacktraceDrawer.tsx';
import { FocusedQuestionCard } from './FocusedQuestionCard.tsx';
import { MistakeVariantBar } from './MistakeVariantBar.tsx';
import { usePaperAttachments } from './QuestionAttachmentUploader.tsx';
import { ReadingWorkspace, readingGroupOf, type MaterialFocus } from './ReadingWorkspace.tsx';
import {
  dispatchFrozenAttempt, draftRaw, draftStorageKey, emptyItem, findIncompleteNumericIndex,
  priorScratch, readDraft, recoverPaperDraft, retireDraft, sameGeneration, writeDraft,
  type ItemState, type ItemTiming, type SittingDraft,
} from './sitting-draft.ts';
import type {
  CompanionCitation, L0Source, OpenedHintState, PreSubmitPitfall, SavedTakeawayState,
  WorkbookMaterialAnchor, WorkbookReviewActions, WorkbookV2Assessment, WorkbookV2Attempt, WorkbookV2Detail,
} from './types.ts';
import { WorkbookBottomDock, WorkbookHeader, WorkbookQuestionNav, WorkbookSubmitConfirm } from './WorkbookChrome.tsx';

type PreSubmitState = { open: boolean; loading: boolean; unavailable: boolean; pitfalls: readonly PreSubmitPitfall[] };
const CLOSED_PRESUBMIT: PreSubmitState = { open: false, loading: false, unavailable: false, pitfalls: [] };

const verdictTone = (result: string | undefined): 'correct' | 'partial' | 'incorrect' | 'pending' | undefined =>
  result === 'correct' || result === 'partial' || result === 'incorrect' || result === 'pending' ? result : undefined;

function setPaperUrlAttempt(attemptId?: string) {
  const url = new URL(location.href);
  if (attemptId) url.searchParams.set('attempt', attemptId);
  else url.searchParams.delete('attempt');
  url.searchParams.delete('item');
  history.replaceState(history.state, '', url);
}

export type WorkbookSurfaceProps = {
  paperId: string;
  initialPaper?: WorkbookV2Detail | undefined;
  l0Sources?: Record<string, L0Source> | undefined;
  onCiteToCompanion?: ((citation: CompanionCitation) => void) | undefined;
  onNavigateQuestion?: ((href: string) => void) | undefined;
  modelSettings?: Resource<Settings> | undefined;
  printHref?: string | undefined;
  singleQuestionOnly?: boolean | undefined;
};

export function WorkbookSurface(props: WorkbookSurfaceProps) {
  const [loadVersion, setLoadVersion] = useState(0);
  return <WorkbookSession key={`${props.paperId}:${loadVersion}`} {...props} onReload={() => setLoadVersion(v => v + 1)} />;
}

function WorkbookSession({
  paperId, initialPaper, l0Sources, onCiteToCompanion, onNavigateQuestion, modelSettings, printHref,
  singleQuestionOnly = false, onReload,
}: WorkbookSurfaceProps & { onReload: () => void }) {
  const [paper, setPaper] = useState<WorkbookV2Detail | null>(() => (initialPaper?.id === paperId ? initialPaper : null));
  const [loadError, setLoadError] = useState('');
  const [index, setIndex] = useState(0);
  const [sitting, setSitting] = useState<SittingDraft | null>(null);
  const [draftError, setDraftError] = useState('');
  const [checkingDraft, setCheckingDraft] = useState(true);
  const [attachmentWarning, setAttachmentWarning] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [preSubmit, setPreSubmit] = useState<PreSubmitState>(CLOSED_PRESUBMIT);
  const [cachedPitfalls, setCachedPitfalls] = useState<readonly PreSubmitPitfall[] | null>(null);
  const [materialFocus, setMaterialFocus] = useState<MaterialFocus | null>(null);
  const [openedHints, setOpenedHints] = useState<Record<string, OpenedHintState>>({});
  const [savedTakeaways, setSavedTakeaways] = useState<Record<string, SavedTakeawayState | null>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [queuedOffline, setQueuedOffline] = useState(false);
  const [submittedAttempt, setSubmittedAttempt] = useState<WorkbookV2Attempt | null>(null);
  const [reviewReload, reloadReview] = useState(0);
  const [reviewLoad, setReviewLoad] = useState<{ key: string; data?: WorkbookReviewActions; error?: string }>();
  const [focusItemId, setFocusItemId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<{ kind: 'assess' | 'correct'; itemId: string } | null>(null);
  const [actionError, setActionError] = useState('');
  const [backtraceOpen, setBacktraceOpen] = useState(false);

  const savedRaw = useRef<string | null>(null);
  const pendingDraftRef = useRef<SittingDraft | null>(null);
  const draftTimerRef = useRef<number | null>(null);
  const checkSnapshot = useRef<ReadonlyMap<string, string> | null>(null);
  const pendingCheck = useRef<AbortController | null>(null);
  const submitLock = useRef(false);
  const justSubmitted = useRef(false);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const timingRef = useRef<Record<string, ItemTiming>>({});
  const activeTimerRef = useRef<{ itemId: string; startedAt: number } | null>(null);

  const watermark = useDraftWatermark();
  const deletionGeneration = useSyncExternalStore(subscribeDeletionWatermark, observedDeletionWatermark);
  const attachments = usePaperAttachments(paperId);
  const assessmentSettings = modelSettings?.data && forTask(modelSettings.data, 'assessment');
  const items = sitting?.items ?? {};

  const reviewKey = `${paperId}:${submittedAttempt?.id ?? ''}:${submittedAttempt?.rev ?? ''}`;
  useEffect(() => {
    if (!submittedAttempt?.id) return;
    const controller = new AbortController();
    void loadReviewActions(paperId, submittedAttempt.id, controller.signal)
      .then(data => { if (!controller.signal.aborted) setReviewLoad({ key: reviewKey, data }); })
      .catch(err => { if (!controller.signal.aborted) setReviewLoad({ key: reviewKey, error: formatLearnerError(err, '无法读取自评与申诉。') }); });
    return () => controller.abort();
  }, [paperId, submittedAttempt?.id, reviewKey, reviewReload]);

  const review = reviewLoad?.key === reviewKey ? reviewLoad.data : undefined;
  const reviewError = reviewLoad?.key === reviewKey ? reviewLoad.error : undefined;
  const updateReview = (update: (data: WorkbookReviewActions) => WorkbookReviewActions) =>
    setReviewLoad(prev => (prev?.key === reviewKey && prev.data ? { key: reviewKey, data: update(prev.data) } : prev));

  const flaggedItems = useMemo(() => new Set(sitting?.flaggedIds ?? []), [sitting?.flaggedIds]);
  const allQuestions = !submittedAttempt
    ? paper?.questions ?? []
    : submittedAttempt.questions ?? (typeof submittedAttempt.paperRev === 'number' && submittedAttempt.paperRev === paper?.revision ? paper.questions : []);
  const questions = !submittedAttempt && sitting?.focusIds.length
    ? allQuestions.filter(q => sitting.focusIds.includes(q.id))
    : allQuestions;
  const total = questions.length;
  const current = questions[index];
  const formalCriteria = submittedAttempt?.formalAssessment?.criteria;
  const readingGroup = useMemo(() => {
    const group = readingGroupOf(questions, current?.id, formalCriteria);
    if (!group || singleQuestionOnly) return null;
    const chars = group.material.paragraphs.reduce((sum, p) => sum + p.text.length, 0);
    return chars >= 240 || group.material.paragraphs.length >= 3 ? group : null;
  }, [questions, current?.id, singleQuestionOnly, formalCriteria]);

  const feedbackByQuestion = useMemo(() => new Map((submittedAttempt?.feedback ?? []).map(r => [r.questionId, r])), [submittedAttempt]);
  const assessmentByQuestion = useMemo(() => new Map<string, WorkbookV2Assessment>((submittedAttempt?.assessments ?? []).map(r => [r.questionId, r])), [submittedAttempt]);
  const correctedItemIds = useMemo(() => new Set(submittedAttempt?.correctedItemIds ?? []), [submittedAttempt]);
  const correctionItemIds = useMemo(() => new Set(submittedAttempt?.correctionItemIds ?? []), [submittedAttempt]);

  const effectiveVerdict = useCallback((itemId: string) => {
    const appeal = review && Object.hasOwn(review.appeals, itemId) ? review.appeals[itemId] : undefined;
    if (appeal?.status === 'resolved' && !appeal.stale) return appeal.resolution.verdict;
    return assessmentByQuestion.get(itemId)?.verdict ?? feedbackByQuestion.get(itemId)?.result;
  }, [review, assessmentByQuestion, feedbackByQuestion]);

  const activeItems = useMemo(() => (current ? [current.id] : []), [current]);
  const presentation = useWorkbookPresentation(
    paperId,
    submittedAttempt ? submittedAttempt.paperRev : paper?.revision,
    activeItems,
    submittedAttempt ? { kind: 'question', attempt: submittedAttempt } : undefined,
  );
  const currentFeedback = current ? feedbackByQuestion.get(current.id) : undefined;
  const solutionEligible = currentFeedback?.expected != null && !(typeof currentFeedback.expected === 'object' && currentFeedback.expected.kind === 'rubric');
  const solutionItems = useMemo(
    () => (submittedAttempt && current && solutionEligible && presentation.allowed ? [current.id] : []),
    [submittedAttempt, current, solutionEligible, presentation.allowed],
  );
  const solutionPresentation = useWorkbookPresentation(
    paperId, submittedAttempt?.paperRev, solutionItems,
    submittedAttempt ? { kind: 'solution', attempt: submittedAttempt } : undefined,
  );

  const clearPendingDraft = useCallback(() => {
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    pendingDraftRef.current = null;
  }, []);

  const commitDraft = useCallback((next: SittingDraft) => {
    try {
      savedRaw.current = writeDraft(paperId, savedRaw.current, next);
      setDraftError('');
      return true;
    } catch (failure) {
      setDraftError(formatLearnerError(failure, '暂时无法保存本机草稿。'));
      return false;
    }
  }, [paperId]);

  const flushDraft = useCallback(() => {
    const pending = pendingDraftRef.current;
    clearPendingDraft();
    return pending ? commitDraft(pending) : true;
  }, [clearPendingDraft, commitDraft]);

  const resetLocalSitting = useCallback((retireRaw: string | null, knownRequestId?: string) => {
    clearPendingDraft();
    if (retireRaw) retireDraft(paperId, retireRaw, knownRequestId);
    savedRaw.current = draftRaw(paperId);
    timingRef.current = {};
    activeTimerRef.current = null;
    setSitting(null);
    setAttachmentWarning(false);
    setConfirmingDiscard(false);
    setPreSubmit(CLOSED_PRESUBMIT);
    attachments.resetAll();
  }, [paperId, clearPendingDraft, attachments.resetAll]);

  useEffect(() => {
    if (initialPaper?.id === paperId) { setPaper(initialPaper); return; }
    const controller = new AbortController();
    loadPaper(paperId, controller.signal)
      .then(loaded => { if (!controller.signal.aborted && (!loaded.id || loaded.id === paperId)) setPaper(loaded); })
      .catch(caught => { if (!controller.signal.aborted) setLoadError(formatLearnerError(caught, '无法打开试卷。')); });
    return () => { controller.abort(); refreshAbortRef.current?.abort(); };
  }, [paperId, initialPaper]);

  useEffect(() => {
    if (!paper || !checkingDraft || !watermark.ready) return;
    const loaded = paper;
    let active = true;
    const params = new URLSearchParams(location.search);
    const requestedItem = params.get('item');
    const selected = loaded.attempts?.find(a => a.id === params.get('attempt'));
    if (requestedItem && !selected?.questions?.some(q => q.id === requestedItem)) {
      setLoadError('这道原题当前无法打开。');
      return;
    }

    void (async () => {
      let recovered: Awaited<ReturnType<typeof recoverPaperDraft>>;
      try {
        recovered = await recoverPaperDraft(paperId, loaded, deletionGeneration, () => active);
        if (!active) return;
        savedRaw.current = recovered.expectedRaw;
        if (recovered.invalidNotice) setDraftError('原草稿已失效。请核对当前试卷后重新作答。');
      } catch (failure) {
        if (active) setLoadError(formatLearnerError(failure, '无法恢复原草稿。'));
        return;
      }
      if (recovered.recoverable) {
        timingRef.current = { ...(recovered.recoverable.timing ?? {}) };
        setSitting(recovered.recoverable);
        setAttachmentWarning(recovered.recoverable.hadAttachments === true && !recovered.recoverable.frozen);
        const focused = recovered.recoverable.focusIds.length
          ? loaded.questions.filter(q => recovered.recoverable!.focusIds.includes(q.id))
          : loaded.questions;
        setIndex(Math.max(0, focused.findIndex(q => q.id === recovered.recoverable!.currentId)));
      }
      setSubmittedAttempt(selected ?? recovered.receivedAttempt ?? (!recovered.recoverable ? loaded.attempts?.[0] : undefined) ?? null);
      if (requestedItem) {
        setIndex(Math.max(0, (selected?.questions ?? loaded.questions ?? []).findIndex(q => q.id === requestedItem)));
        setFocusItemId(requestedItem);
      }
      setCheckingDraft(false);
    })();
    return () => { active = false; };
  }, [paper, paperId, checkingDraft, watermark.ready, deletionGeneration]);

  useEffect(() => {
    const onPageHide = () => { flushDraft(); };
    window.addEventListener('pagehide', onPageHide);
    return () => { window.removeEventListener('pagehide', onPageHide); flushDraft(); };
  }, [flushDraft]);

  useEffect(() => {
    if (!sitting || sameGeneration(sitting.requestId)) return;
    resetLocalSitting(savedRaw.current, sitting.requestId);
    setIndex(0);
    setDraftError('隐私记录已更新，原草稿已清除。');
  }, [deletionGeneration, sitting, resetLocalSitting]);

  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key === draftStorageKey(paperId) && event.newValue !== savedRaw.current) {
        clearPendingDraft();
        setDraftError('另一窗口已更新草稿。请重新打开试卷继续。');
      }
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [paperId, clearPendingDraft]);

  const saveSitting = useCallback((next: SittingDraft, immediate = false) => {
    if (immediate) {
      clearPendingDraft();
      if (!commitDraft(next)) return false;
      setSitting(next);
      return true;
    }
    setSitting(next);
    pendingDraftRef.current = next;
    if (draftTimerRef.current !== null) window.clearTimeout(draftTimerRef.current);
    draftTimerRef.current = window.setTimeout(() => { flushDraft(); }, 250);
    return true;
  }, [clearPendingDraft, commitDraft, flushDraft]);

  const newSitting = useCallback((focusIds: string[] = []): SittingDraft | null => {
    if (!watermark.ready || !paper) return null;
    try {
      return { requestId: submissionId(), revision: paper.revision ?? null, items: {}, focusIds, flaggedIds: [], currentId: null, frozen: false, consentedIds: [] };
    } catch {
      setDraftError('暂时无法在此浏览器建立新草稿。');
      return null;
    }
  }, [paper, watermark.ready]);

  const mutateSitting = useCallback((transform: (draft: SittingDraft) => SittingDraft) => {
    const currentSitting = sitting ?? newSitting();
    if (!currentSitting || currentSitting.frozen || submitLock.current) return;
    saveSitting(transform(currentSitting));
  }, [sitting, newSitting, saveSitting]);

  const hasAttachments = Object.values(attachments.itemsByQuestion).some(entries => entries.length > 0);
  useEffect(() => {
    if (checkingDraft || submittedAttempt || attachmentWarning || hasAttachments === Boolean(sitting?.hadAttachments)) return;
    mutateSitting(draft => ({ ...draft, hadAttachments: hasAttachments }));
  }, [checkingDraft, hasAttachments, sitting?.hadAttachments, submittedAttempt, attachmentWarning, mutateSitting]);

  const patchItem = useCallback((itemId: string, patch: Partial<ItemState>) => {
    mutateSitting(draft => {
      const previous = draft.items[itemId] ?? emptyItem();
      const imported = !paper?.attempts?.length && previous.scratch === undefined ? priorScratch(paperId, itemId) : '';
      return {
        ...draft,
        currentId: itemId,
        items: { ...draft.items, [itemId]: { ...previous, ...(imported && { scratch: imported }), ...patch } },
      };
    });
  }, [mutateSitting, paper?.attempts?.length, paperId]);

  const answered = useMemo(
    () => new Set(questions.filter(q => (items[q.id]?.answer ?? '').trim() !== '' || (attachments.summariesByQuestion[q.id]?.done ?? 0) > 0).map(q => q.id)),
    [questions, items, attachments.summariesByQuestion],
  );

  const toggleFlag = (itemId: string) => mutateSitting(draft => ({
    ...draft,
    currentId: itemId,
    flaggedIds: draft.flaggedIds.includes(itemId) ? draft.flaggedIds.filter(id => id !== itemId) : [...draft.flaggedIds, itemId],
  }));

  const modelGradingItems = questions.filter(q => answered.has(q.id) && q.kind === 'bank' && q.requiresAssessmentConsent);
  const gradingExceptions = Array.isArray(sitting?.assessmentExcludedIds) ? sitting.assessmentExcludedIds : [];
  const modelGradingIds = modelGradingItems.filter(q => !gradingExceptions.includes(q.id)).map(q => q.id);

  const includeInModelGrading = (itemId: string, included: boolean) => mutateSitting(draft => {
    const ids = new Set(Array.isArray(draft.assessmentExcludedIds) ? draft.assessmentExcludedIds : []);
    if (included) ids.delete(itemId);
    else ids.add(itemId);
    return { ...draft, assessmentExcludedIds: [...ids] };
  });

  const flushActiveTiming = useCallback((restart = false) => {
    const running = activeTimerRef.current;
    if (!running) return;
    const now = Date.now();
    const elapsed = Math.max(0, now - running.startedAt);
    const prev = timingRef.current[running.itemId] ?? { ms: 0 };
    timingRef.current[running.itemId] = { ...prev, ms: prev.ms + elapsed };
    activeTimerRef.current = restart ? { itemId: running.itemId, startedAt: now } : null;
  }, []);

  useEffect(() => {
    if (checkingDraft || submittedAttempt || sitting?.frozen || !current) {
      flushActiveTiming(false);
      return;
    }
    const itemId = current.id;
    const start = () => {
      if (document.visibilityState === 'visible' && !activeTimerRef.current) {
        activeTimerRef.current = { itemId, startedAt: Date.now() };
      }
    };
    const pause = () => { flushActiveTiming(false); };
    const onVisibility = () => { if (document.visibilityState === 'visible') start(); else pause(); };
    start();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', pause);
    window.addEventListener('focus', start);
    window.addEventListener('pagehide', pause);
    return () => {
      flushActiveTiming(false);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', pause);
      window.removeEventListener('focus', start);
      window.removeEventListener('pagehide', pause);
    };
  }, [checkingDraft, submittedAttempt, sitting?.frozen, current?.id, flushActiveTiming]);

  useEffect(() => {
    if (!paper || paper.sealedPractice || submittedAttempt || checkingDraft) { setCachedPitfalls(null); return; }
    const controller = new AbortController();
    void loadPreSubmitPitfalls(paperId, controller.signal)
      .then(list => { if (!controller.signal.aborted) setCachedPitfalls(list); })
      .catch(() => { if (!controller.signal.aborted) setCachedPitfalls(null); });
    return () => controller.abort();
  }, [paperId, paper?.id, paper?.sealedPractice, submittedAttempt, checkingDraft]);

  const go = useCallback((next: number, focus = false) => {
    const target = questions[next];
    if (!target) return;
    if (!submittedAttempt && current && current.id !== target.id && !sitting?.frozen) {
      flushActiveTiming(false);
      const prevEntry = timingRef.current[current.id] ?? { ms: 0 };
      if (!answered.has(current.id)) timingRef.current[current.id] = { ...prevEntry, skipped: true };
      const targetEntry = timingRef.current[target.id] ?? { ms: 0 };
      if (targetEntry.skipped) timingRef.current[target.id] = { ...targetEntry, returned: true };
    }
    setIndex(next);
    setFocusItemId(focus ? target.id : null);
    if (!submittedAttempt && sitting && !sitting.frozen && !submitLock.current) {
      saveSitting({ ...sitting, currentId: target.id, timing: { ...timingRef.current } });
    }
  }, [questions, current, answered, submittedAttempt, sitting, saveSitting, flushActiveTiming]);

  useEffect(() => {
    if (total <= 1) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented || isImeComposing(event)) return;
      const t = event.target instanceof HTMLElement ? event.target : null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if (event.key === 'ArrowLeft' && index > 0) { event.preventDefault(); go(index - 1, true); }
      else if (event.key === 'ArrowRight' && index < total - 1) { event.preventDefault(); go(index + 1, true); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [go, index, total]);

  const submit = useCallback(async (gradeWithModel = false) => {
    if (!paper || paper.id !== paperId || !watermark.ready || attachments.lock.locked || submitLock.current || submittedAttempt || attachmentWarning) return;
    if (!sitting?.frozen && !answered.size) return;
    if (!flushDraft()) return;
    const active = readDraft(savedRaw.current, paper);
    if (!active || active.requestId !== sitting?.requestId || draftRaw(paperId) !== savedRaw.current || !sameGeneration(active.requestId)) return;
    if (!active.frozen) {
      const incomplete = findIncompleteNumericIndex(questions, active.items);
      if (incomplete >= 0) {
        setIndex(incomplete);
        setError(`第 ${incomplete + 1} 题的数值指数尚未写完，请补全后交卷。`);
        return;
      }
    }
    flushActiveTiming(false);
    const timingSnapshot = { ...timingRef.current };
    const consentedIds = gradeWithModel ? modelGradingIds : [];
    if (!active.frozen && !saveSitting({ ...active, timing: timingSnapshot, consentedIds, frozen: true }, true)) return;
    const frozenRaw = savedRaw.current;
    const isCurrentSitting = () => draftRaw(paperId) === frozenRaw && sameGeneration(active.requestId);
    submitLock.current = true;
    setBusy(true);
    setError('');
    setQueuedOffline(false);
    try {
      const outcome = await dispatchFrozenAttempt({
        paperId, paper, questions, active: { ...active, timing: timingSnapshot },
        itemsByQuestion: attachments.itemsByQuestion,
        checkSnapshot: checkSnapshot.current,
        consentedIds, frozenRaw, isCurrentSitting, liveTiming: timingSnapshot,
      });
      if (outcome.kind === 'ok') {
        justSubmitted.current = true;
        resetLocalSitting(null);
        setSubmittedAttempt(outcome.attempt);
        setPaper(outcome.paper);
        setIndex(0);
      } else if (outcome.kind === 'deleted') {
        resetLocalSitting(frozenRaw, active.requestId);
        setError('隐私记录已更新，原草稿已清除。');
      } else if (outcome.kind === 'unfreeze' && frozenRaw) {
        if (saveSitting({ ...active, frozen: false, requestId: submissionId() }, true)) {
          retireDraft(paperId, frozenRaw, active.requestId);
          setError(outcome.message);
        }
      } else if (outcome.kind === 'queued') {
        setQueuedOffline(true);
      } else if (outcome.kind === 'error') {
        setError(outcome.cause !== undefined ? formatLearnerError(outcome.cause, outcome.message) : outcome.message);
      }
    } finally {
      submitLock.current = false;
      setBusy(false);
    }
  }, [
    paper, watermark.ready, attachments, submittedAttempt, attachmentWarning, sitting,
    saveSitting, flushDraft, flushActiveTiming, questions, paperId, answered.size, modelGradingIds, resetLocalSitting,
  ]);

  useEffect(() => {
    setPreSubmit(CLOSED_PRESUBMIT);
    checkSnapshot.current = null;
    return () => { pendingCheck.current?.abort(); };
  }, [paperId, sitting?.requestId, submittedAttempt?.id]);

  function closeSubmitCard() {
    pendingCheck.current?.abort();
    pendingCheck.current = null;
    setPreSubmit(prev => ({ ...prev, open: false, loading: false }));
  }

  function beginSubmit() {
    if (sitting?.frozen) { void submit(); return; }
    if (!sitting || !answered.size || busy || preSubmit.open) return;
    flushActiveTiming(true);
    const initialAnswers = new Map(questions.map(q => [q.id, items[q.id]?.answer ?? '']));
    setError('');
    setActionError('');
    if (cachedPitfalls !== null) {
      if (cachedPitfalls.length) checkSnapshot.current ??= initialAnswers;
      setPreSubmit({ open: true, loading: false, unavailable: false, pitfalls: cachedPitfalls });
      return;
    }
    const controller = new AbortController();
    pendingCheck.current = controller;
    setPreSubmit({ open: true, loading: true, unavailable: false, pitfalls: [] });
    const finish = (pitfalls: readonly PreSubmitPitfall[], unavailable = false) => {
      if (controller.signal.aborted) return;
      pendingCheck.current = null;
      if (pitfalls.length) checkSnapshot.current ??= initialAnswers;
      setPreSubmit({ open: true, loading: false, unavailable, pitfalls });
    };
    void loadPreSubmitPitfalls(paperId, controller.signal).then(
      pitfalls => { setCachedPitfalls(pitfalls); finish(pitfalls); },
      failure => finish([], !(failure instanceof ApiError && failure.status === 404)),
    );
  }

  function startRedo(focusIds: string[]) {
    const next = newSitting(focusIds);
    if (!next || !saveSitting(next, true)) return;
    timingRef.current = {};
    activeTimerRef.current = null;
    setIndex(0);
    setError('');
    setQueuedOffline(false);
    setActionError('');
    setAttachmentWarning(false);
    setSubmittedAttempt(null);
    setOpenedHints({});
    setSavedTakeaways({});
    attachments.resetAll();
    setPaperUrlAttempt();
    reviewHeading.current?.scrollIntoView({ block: 'start' });
  }

  function selectAttempt(attempt: WorkbookV2Attempt) {
    setIndex(0);
    setActionError('');
    setConfirmingDiscard(false);
    setSubmittedAttempt(attempt);
    setPaperUrlAttempt(attempt.id);
    reviewHeading.current?.focus();
  }

  function discardSitting() {
    if (!sitting || sitting.frozen) return;
    flushDraft();
    if (!savedRaw.current) return;
    if (draftRaw(paperId) !== savedRaw.current) { setDraftError('另一窗口已更新草稿。请重新打开试卷继续。'); return; }
    resetLocalSitting(savedRaw.current, sitting.requestId);
    setOpenedHints({});
    setError('');
    setQueuedOffline(false);
    const latest = paper?.attempts?.[0];
    if (latest) selectAttempt(latest);
    else setIndex(0);
  }

  const jumpToQuestion = useCallback((itemId: string) => {
    const nextIndex = questions.findIndex(q => q.id === itemId);
    if (nextIndex < 0) return;
    go(nextIndex);
    setFocusItemId(itemId);
    setMaterialFocus(null);
  }, [questions, go]);

  const applyLoadedPaper = useCallback((next: WorkbookV2Detail) => {
    setPaper(next);
    setSubmittedAttempt(prev => (!prev ? next.attempts?.[0] ?? null : next.attempts?.find(a => a.id === prev.id) ?? next.attempts?.[0] ?? null));
  }, []);

  const refreshPaper = useCallback(async () => {
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    const next = await loadPaper(paperId, controller.signal);
    if (!controller.signal.aborted) applyLoadedPaper(next);
  }, [paperId, applyLoadedPaper]);

  const runReviewAction = useCallback(async (
    kind: 'assess' | 'correct',
    itemId: string,
    task: () => Promise<void>,
    onError: (caught: unknown) => string,
  ) => {
    if (!submittedAttempt || busyAction) return;
    setActionError('');
    setBusyAction({ kind, itemId });
    try {
      await task();
    } catch (caught: unknown) {
      setActionError(onError(caught));
    } finally {
      setBusyAction(null);
    }
  }, [submittedAttempt, busyAction]);

  const handleAssess = (itemId: string) => {
    if (!submittedAttempt || !assessmentSettings) return;
    const route = selectedRoute(assessmentSettings);
    void runReviewAction('assess', itemId, async () => {
      const next = await assessRubric(paperId, submittedAttempt.id, {
        requestId: requestId(), questionId: itemId, consent: 'send-question-answer-rubric',
        providerBaseUrl: assessmentSettings.baseUrl, ...(route ? { route } : {}),
      });
      applyLoadedPaper(next);
    }, caught => formatLearnerError(caught, '批改没有完成。'));
  };

  const handleCorrect = (itemId: string, attemptRev: number) => {
    if (!submittedAttempt) return;
    void runReviewAction('correct', itemId, async () => {
      await markCorrected(paperId, submittedAttempt.id, { requestId: requestId(), attemptRev, itemId });
      await refreshPaper();
    }, caught => (deletedSubmission(caught) ? '隐私记录已更新，请重新打开原作答。' : '未能记录订正，请重试。'));
  };

  useEffect(() => {
    if (submittedAttempt && justSubmitted.current) {
      justSubmitted.current = false;
      reviewHeading.current?.focus();
      reviewHeading.current?.scrollIntoView({ block: 'start' });
    }
  }, [submittedAttempt]);
  useEffect(() => {
    if (!focusItemId) return;
    const el = document.querySelector<HTMLElement>(`[data-wbv2-question-id="${CSS.escape(focusItemId)}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'start' });
    el.focus({ preventScroll: true });
    setFocusItemId(null);
  }, [focusItemId, presentation.allowed]);
  useEffect(() => { setBacktraceOpen(false); }, [paperId, current?.id]);

  const currentMaterialAnchors = useMemo(() => {
    const anchors = current && formalCriteria ? formalCriteria.filter(c => c.itemId === current.id).flatMap(c => [...(c.materialAnchors ?? [])]) : [];
    return anchors.length ? anchors : undefined;
  }, [current, formalCriteria]);

  const jumpToMaterial = useCallback((anchor: WorkbookMaterialAnchor) => {
    setMaterialFocus(prev => ({ ...anchor, paragraphId: readingGroup?.anchorIds.get(anchor) ?? anchor.paragraphId, nonce: (prev?.nonce ?? 0) + 1 }));
  }, [readingGroup]);

  const retryIds = useMemo(
    () => (submittedAttempt && paper ? paper.questions.filter(q => effectiveVerdict(q.id) === 'incorrect' || effectiveVerdict(q.id) === 'partial').map(q => q.id) : []),
    [submittedAttempt, paper, effectiveVerdict],
  );

  if (loadError) {
    return (
      <div className="wbv2">
        <EmptyState title={singleQuestionOnly ? '题目暂时打不开' : '暂时无法打开试卷'} description={loadError}
          action={<Button variant="tonal" onClick={onReload}>{singleQuestionOnly ? '重试' : '重新打开'}</Button>} />
      </div>
    );
  }
  if (!paper) return <div className="wbv2"><LoadingIndicator label="正在打开试卷…" /></div>;
  if (checkingDraft) return <div className="wbv2">{watermark.notice ?? <LoadingIndicator label="正在恢复答题进度…" />}</div>;

  const currentItem = current ? (items[current.id] ?? emptyItem()) : emptyItem();
  const rawAnswer = current ? submittedAttempt?.answers?.[current.id] : undefined;
  const currentSubmittedAnswer = typeof rawAnswer === 'string' || typeof rawAnswer === 'number' || rawAnswer === null ? rawAnswer : undefined;
  const reviewFeedback = currentFeedback && solutionEligible && !solutionPresentation.allowed
    ? { ...currentFeedback, expected: null, explanation: null }
    : currentFeedback;
  const currentAssessment = current ? assessmentByQuestion.get(current.id) : undefined;
  const currentAppeal = current && review && Object.hasOwn(review.appeals, current.id) ? review.appeals[current.id] : undefined;
  const currentSelf = current && review && Object.hasOwn(review.selfEvaluations, current.id) ? review.selfEvaluations[current.id] : undefined;
  const currentReviewVerdict = current ? effectiveVerdict(current.id) : undefined;
  const currentCorrected = current ? correctedItemIds.has(current.id) : false;
  const currentAssessEligible = submittedAttempt !== null && current?.kind === 'rubric' && currentFeedback?.answer != null &&
    (currentAssessment === undefined || currentAssessment.verdict === 'pending') && Boolean(assessmentSettings);
  const currentCorrection = submittedAttempt && current && currentFeedback &&
    (currentCorrected || currentReviewVerdict === 'incorrect' || currentReviewVerdict === 'partial') &&
    currentFeedback.answer != null && correctionItemIds.has(current.id) && typeof submittedAttempt.rev === 'number'
    ? { attemptRev: submittedAttempt.rev, recorded: currentCorrected }
    : undefined;
  const currentMistake = Boolean(submittedAttempt && current && (currentReviewVerdict === 'incorrect' || currentReviewVerdict === 'partial'));
  const submissionBlocked = !watermark.ready || attachments.lock.locked || busy || attachmentWarning || (!sitting?.frozen && !answered.size);

  const activeCard = current ? (
    <FocusedQuestionCard
      key={submittedAttempt ? `${reviewKey}:${current.id}` : `${paperId}:${current.id}`}
      paperId={paperId}
      paperRev={submittedAttempt ? (submittedAttempt.paperRev ?? paper.revision) : paper.revision}
      index={index} total={total} question={current}
      answer={submittedAttempt ? '' : currentItem.answer}
      onAnswer={submittedAttempt ? () => {} : (itemId, nextAnswer) => patchItem(itemId, { answer: nextAnswer })}
      attachmentController={attachments}
      hintLadder={paper.hintLadders?.[current.id]}
      masterFirst30s={paper.masterFirst30s?.[current.id]}
      onCite={onCiteToCompanion}
      hideSharedMaterial={readingGroup !== null}
      submitted={Boolean(submittedAttempt)}
      disabled={submittedAttempt ? true : busy || !watermark.ready || sitting?.frozen === true}
      {...(submittedAttempt ? {
        reviewAttachments: submittedAttempt.questionAttachments?.[current.id],
        feedback: reviewFeedback,
        submittedAnswer: currentSubmittedAnswer,
        savedTakeaway: savedTakeaways[current.id],
        onSavedTakeawayChange: (itemId: string, next: SavedTakeawayState | null) => setSavedTakeaways(p => ({ ...p, [itemId]: next })),
        attemptId: submittedAttempt.id,
        attemptRev: submittedAttempt.rev,
        assessment: currentAssessment,
        assessEligible: currentAssessEligible,
        assessing: busyAction?.kind === 'assess' && busyAction.itemId === current.id,
        onAssess: currentAssessEligible ? () => handleAssess(current.id) : undefined,
        assessmentDestination: assessmentSettings && { model: assessmentSettings.model, baseUrl: assessmentSettings.baseUrl },
        correction: currentCorrection,
        correctionBusy: busyAction?.kind === 'correct' && busyAction.itemId === current.id,
        onCorrect: currentCorrection ? () => handleCorrect(current.id, currentCorrection.attemptRev) : undefined,
        reviewActions: review ? {
          paperId, attemptId: submittedAttempt.id, itemId: current.id, self: currentSelf, appeal: currentAppeal,
          suggestPartial: currentReviewVerdict === 'partial',
          onSelf: value => updateReview(d => ({ ...d, selfEvaluations: { ...d.selfEvaluations, [current.id]: value } })),
          onAppeal: value => {
            updateReview(d => ({ ...d, appeals: { ...d.appeals, [current.id]: value } }));
            if (value.status === 'resolved') void refreshPaper().catch(() => setActionError('复核结论已保存，卷面刷新失败。'));
          },
        } : undefined,
        criteria: formalCriteria?.filter(c => c.itemId === current.id),
        materialAnchors: currentMaterialAnchors,
        onJumpToMaterial: jumpToMaterial,
        materialFocus: readingGroup ? null : materialFocus,
      } : {
        l0Source: (l0Sources ?? paper.l0Sources)?.[current.id],
        openedHint: openedHints[current.id],
        onOpenedHintChange: (itemId: string, next: OpenedHintState) => setOpenedHints(p => ({ ...p, [itemId]: next })),
        scratch: currentItem.scratch ?? (!paper.attempts?.length ? priorScratch(paperId, current.id) : ''),
        onScratchChange: (value: string) => patchItem(current.id, { scratch: value }),
        assessmentConsent: sitting?.frozen ? sitting.consentedIds?.includes(current.id) === true : !gradingExceptions.includes(current.id),
        onAssessmentConsent: (value: boolean) => includeInModelGrading(current.id, value),
      })}
    />
  ) : null;

  const statusLine = (msg: string | undefined, fallback: string, idleClass: string, onRetry: () => void) => (
    <p className={msg ? 'wbv2-error' : idleClass} role={msg ? 'alert' : 'status'}>
      {msg ?? fallback}
      {msg && <button type="button" className="wbv2-jump" onClick={onRetry}>重试</button>}
    </p>
  );

  return (
    <div className="wbv2">
      <WorkbookHeader
        paperId={paperId} paper={paper} sitting={sitting} submittedAttempt={submittedAttempt}
        currentId={current?.id} answeredCount={answered.size} total={total}
        singleQuestionOnly={singleQuestionOnly}
        busy={busy} preSubmitOpen={preSubmit.open} busyAction={Boolean(busyAction)}
        watermarkReady={watermark.ready} retryIds={retryIds} printHref={printHref}
        reviewHeadingRef={reviewHeading}
        onSelectAttempt={selectAttempt}
        onContinueDraft={() => {
          if (!sitting) return;
          setConfirmingDiscard(false);
          setSubmittedAttempt(null);
          const list = sitting.focusIds.length ? paper.questions.filter(q => sitting.focusIds.includes(q.id)) : paper.questions;
          setIndex(Math.max(0, list.findIndex(q => q.id === sitting.currentId)));
          setPaperUrlAttempt();
        }}
        onRequestDiscard={() => setConfirmingDiscard(true)}
        onStartRedo={startRedo}
        onRefreshPaper={() => void refreshPaper().catch(() => setActionError('暂时无法刷新批改进度。'))}
        onJumpToQuestion={jumpToQuestion}
      />

      {draftError && <Banner tone="danger" action={<Button variant="text" size="sm" onClick={onReload}>{singleQuestionOnly ? '重试' : '重新打开'}</Button>}>{draftError}</Banner>}
      {confirmingDiscard && (
        <Banner tone="amber" action={<><Button variant="danger" size="sm" onClick={discardSitting}>确认放弃</Button><Button variant="text" size="sm" onClick={() => setConfirmingDiscard(false)}>保留草稿</Button></>}>
          放弃后，本次未交卷的内容将被清除。
        </Banner>
      )}
      {attachmentWarning && !submittedAttempt && (
        <Banner tone="info" action={<Button variant="text" size="sm" onClick={() => setAttachmentWarning(false)}>已核对</Button>}>这次作答曾添加手写图，刷新后需要重新选择图片。</Banner>
      )}
      {total === 0 && submittedAttempt && <p className="wbv2-confirm-text" role="status">这次作答的原卷题面暂时无法打开。</p>}

      {!singleQuestionOnly && total > 1 && (
        <WorkbookQuestionNav
          questions={questions} index={index} submitted={Boolean(submittedAttempt)}
          answered={answered} flaggedItems={flaggedItems} correctedItemIds={correctedItemIds}
          summariesByQuestion={attachments.summariesByQuestion} verdictOf={effectiveVerdict}
          onGo={go}
        />
      )}

      {current && (
        <>
          {!presentation.allowed && (
            <Banner tone={presentation.error ? 'danger' : 'info'}
              action={presentation.error ? <Button variant="text" size="sm" onClick={presentation.retry}>重试</Button> : undefined}>
              {presentation.error ?? (submittedAttempt ? '正在加载历史题面…' : '正在准备题面…')}
            </Banner>
          )}
          <QuestionPresentation value={presentation.questionPermit}>
            {presentation.allowed && (
              <ErrorBoundary scope="card" resetKey={`${paperId}:${current.id}`} title="这道题暂时无法显示">
                {readingGroup ? (
                  <ReadingWorkspace
                    key={`reading:${submittedAttempt ? reviewKey : paperId}:${readingGroup.key}`}
                    group={readingGroup} currentId={current.id} submitted={Boolean(submittedAttempt)}
                    verdictOf={qId => submittedAttempt ? verdictTone(effectiveVerdict(qId)) : undefined}
                    answered={answered} onJump={jumpToQuestion}
                    {...(submittedAttempt ? { onOpenQuestion: jumpToQuestion } : {})}
                    focus={submittedAttempt ? materialFocus : null}
                  >
                    {activeCard}
                  </ReadingWorkspace>
                ) : activeCard}
              </ErrorBoundary>
            )}
          </QuestionPresentation>

          {submittedAttempt && presentation.allowed && !review &&
            statusLine(reviewError, '正在读取自评与申诉…', 'wbv2-confirm-text', () => { setReviewLoad(undefined); reloadReview(c => c + 1); })}
          {submittedAttempt && solutionEligible && !solutionPresentation.allowed && presentation.allowed &&
            statusLine(solutionPresentation.error, '正在准备参考答案与解析…', 'wbv2-attach-note info', solutionPresentation.retry)}
          {currentMistake && submittedAttempt && (
            <Disclosure className="wbv2-more-review" variant="card" summary="更多复盘方式">
              <MistakeVariantBar key={`${submittedAttempt.id}:${current.id}`} paperId={paperId} attemptId={submittedAttempt.id}
                attemptRev={submittedAttempt.rev} questionId={current.id} questionIndex={index} questionPrompt={current.prompt}
                onCite={onCiteToCompanion} onNavigate={onNavigateQuestion} />
              <WorkbookBacktraceReview key={`${reviewKey}:${current.id}:${deletionGeneration}`} open={backtraceOpen}
                onOpen={() => setBacktraceOpen(true)} onClose={() => setBacktraceOpen(false)} paperId={paperId}
                questionId={current.id} questionNumber={index + 1} attemptId={submittedAttempt.id}
                onCite={onCiteToCompanion} onNavigateQuestion={onNavigateQuestion} />
            </Disclosure>
          )}
        </>
      )}

      {!submittedAttempt && !preSubmit.open && answered.size > 0 && cachedPitfalls && cachedPitfalls.length > 0 && (
        <aside className="wbv2-pitfall-strip" aria-label="卷前防踩坑提醒">
          <p className="wbv2-pitfall-head">卷前防踩坑提醒（无剧透，可直接交卷）</p>
          <ul className="wbv2-pitfall-list">
            {cachedPitfalls.map(pitfall => (
              <li key={pitfall.text}>
                <span>{pitfall.text}</span>
                {pitfall.anchors.map(anchor => (
                  <Button key={anchor.itemId} variant="text" size="sm" onClick={() => {
                    if (!checkSnapshot.current) checkSnapshot.current = new Map(questions.map(q => [q.id, items[q.id]?.answer ?? '']));
                    jumpToQuestion(anchor.itemId);
                  }}>第 {anchor.number} 题</Button>
                ))}
              </li>
            ))}
          </ul>
        </aside>
      )}

      {preSubmit.open && !submittedAttempt && (
        <WorkbookSubmitConfirm
          answeredCount={answered.size} total={total}
          loading={preSubmit.loading} unavailable={preSubmit.unavailable} pitfalls={preSubmit.pitfalls}
          modelGradingIdsCount={modelGradingIds.length} modelGradingTotal={modelGradingItems.length}
          modelName={assessmentSettings?.model} submissionBlocked={submissionBlocked}
          onJumpToItem={itemId => { closeSubmitCard(); jumpToQuestion(itemId); }}
          onSubmit={gradeWithModel => { closeSubmitCard(); void submit(gradeWithModel); }}
          onBackToBlank={() => {
            closeSubmitCard();
            const blank = questions.find(q => !answered.has(q.id));
            if (blank) jumpToQuestion(blank.id);
          }}
        />
      )}

      {!submittedAttempt && (
        <WorkbookBottomDock
          questions={questions} currentId={current?.id} index={index} total={total}
          lock={attachments.lock} queuedOffline={queuedOffline} error={error}
          frozen={sitting?.frozen === true} busy={busy} watermarkNotice={watermark.notice}
          flagged={Boolean(current && flaggedItems.has(current.id))}
          submissionBlocked={submissionBlocked} preSubmitOpen={preSubmit.open}
          onGo={go} onToggleFlag={toggleFlag} onBeginSubmit={beginSubmit}
        />
      )}
      {submittedAttempt && actionError && <p className="wbv2-error" role="alert">{actionError}</p>}
    </div>
  );
}

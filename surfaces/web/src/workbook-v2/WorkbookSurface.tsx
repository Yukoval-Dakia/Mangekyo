import { AssessmentChecks, AssessTrigger, type CorrectionReflection } from './RubricAssessmentCard.tsx';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { deletedSubmission, formatLearnerError, repairStep, requestId, submissionId, type Settings } from '../api.ts';
import { observedDeletionWatermark, subscribeDeletionWatermark } from '../deletion-watermark.ts';
import { assessmentNote } from '../learning-labels.ts';
import { useDraftWatermark } from '../draft-watermark.tsx';
import { loadWorkspaceProviders, type WorkspaceProvider } from '../workspace-access.tsx';
import { forTask, selectedRoute } from '../model-route.ts';
import { subscribeQueueChanged } from '../offline/client-store.ts';
import type { OutboxReplayEvent } from '../offline-queue.ts';
import { openDeskLens, setDeskLensSpoilerShield } from '../shell/desk-lens-events.ts';
import { Banner, Button, Disclosure, EmptyState, LoadingIndicator } from '../ui';
import { subscribeProcessTraces } from '../ui/ProcessTraceAnchorPill';
import { ErrorBoundary } from '../ui/ErrorBoundary';
import { isImeComposing } from '../ui/ime';
import { QuestionPresentation, useWorkbookPresentation } from '../workbook-presentation.tsx';
import type { Resource } from '../workspace.tsx';
import {
  ApiError, loadFaultPatterns, loadPaper, loadPreSubmitCue, loadPreSubmitPitfalls, loadReviewActions,
  markCorrected, recheckCritique, setAttemptResearch, setAttemptTeaching, type FaultPatternWire,
} from './api.ts';
import { WorkbookBacktraceReview } from './DualBacktraceDrawer.tsx';
import { ExamPacingMirrorCard, PacingOpeningReminder } from './ExamPacingMirror.tsx';
import { FocusedQuestionCard } from './FocusedQuestionCard.tsx';
import { useRubricGrading } from './rubric-grading.ts';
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
import { AttemptUses } from './AttemptUses.tsx';
import { WorkbookBottomDock, WorkbookHeader, WorkbookQuestionNav, WorkbookSubmitConfirm } from './WorkbookChrome.tsx';

type PreSubmitState = { open: boolean; loading: boolean; unavailable: boolean; pitfalls: readonly PreSubmitPitfall[] };
type SubmitState = { busy: boolean; error: string; queued: boolean };
type ReviewAction = 'assess' | 'correct' | 'recheck' | 'repair' | 'teaching' | 'research';
const CLOSED_PRESUBMIT: PreSubmitState = { open: false, loading: false, unavailable: false, pitfalls: [] };
const IDLE_SUBMIT: SubmitState = { busy: false, error: '', queued: false };

const verdictTone = (r: string | undefined): 'correct' | 'partial' | 'incorrect' | 'pending' | undefined =>
  r === 'correct' || r === 'partial' || r === 'incorrect' || r === 'pending' ? r : undefined;
const isMistake = (v: string | undefined) => v === 'incorrect' || v === 'partial';
const own = <T,>(rec: Record<string, T> | undefined, id?: string) => (id && rec && Object.hasOwn(rec, id) ? rec[id] : undefined);
const filterFocused = <T extends { id: string }>(list: readonly T[], ids?: readonly string[]) =>
  ids?.length ? list.filter(q => ids.includes(q.id)) : list;

function formatGradingErrorMessage(order: number, message: string): string {
  const trimmed = message.trim();
  const prefix = trimmed.startsWith('批改未完成') || trimmed.startsWith('批注未完成') ? '' : '批改未完成。';
  return `第 ${order + 1} 题${prefix}${trimmed}`;
}

function runAbortable<T>(run: (signal: AbortSignal) => Promise<T>, onOk: (value: T) => void, onErr?: (err: unknown) => void) {
  const ac = new AbortController();
  void run(ac.signal).then(
    v => { if (!ac.signal.aborted) onOk(v); },
    e => { if (!ac.signal.aborted) onErr?.(e); },
  );
  return () => ac.abort();
}

function listen(target: EventTarget, event: string, handler: EventListener) {
  target.addEventListener(event, handler);
  return () => target.removeEventListener(event, handler);
}

function setPaperUrlAttempt(attemptId?: string) {
  const url = new URL(location.href);
  if (attemptId) url.searchParams.set('attempt', attemptId);
  else url.searchParams.delete('attempt');
  url.searchParams.delete('item');
  history.replaceState(history.state, '', url);
}

export type WorkbookSurfaceProps = {
  paperId: string; initialPaper?: WorkbookV2Detail | undefined; l0Sources?: Record<string, L0Source> | undefined;
  onCiteToCompanion?: ((citation: CompanionCitation) => void) | undefined;
  onNavigateQuestion?: ((href: string) => void) | undefined;
  modelSettings?: Resource<Settings> | undefined; printHref?: string | undefined; singleQuestionOnly?: boolean | undefined;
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
  const [submitState, setSubmitState] = useState<SubmitState>(IDLE_SUBMIT);
  const [submittedAttempt, setSubmittedAttempt] = useState<WorkbookV2Attempt | null>(null);
  const [reviewReload, reloadReview] = useState(0);
  const [reviewLoad, setReviewLoad] = useState<{ key: string; data?: WorkbookReviewActions; error?: string }>();
  const [focusItemId, setFocusItemId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<{ kind: ReviewAction; itemId: string } | null>(null);
  const [actionError, setActionError] = useState('');
  const [backtraceOpen, setBacktraceOpen] = useState(false);
  const [faultPattern, setFaultPattern] = useState<FaultPatternWire | null>(null);

  const [cueMount, setCueMount] = useState<HTMLDivElement | null>(null);
  const [cue, setCue] = useState<{ key: string; text: string }>();
  const [graduation, setGraduation] = useState<WorkbookV2Detail['inhibitionGraduation']>();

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
  const [workspaceProviders, setWorkspaceProviders] = useState<WorkspaceProvider[]>([]);
  useEffect(() => {
    if (!assessmentSettings?.hasKey) return;
    const controller = new AbortController();
    void loadWorkspaceProviders(controller.signal).then(result => {
      if (!controller.signal.aborted) setWorkspaceProviders(result.providers ?? []);
    }, () => {});
    return () => controller.abort();
  }, [assessmentSettings?.activeProviderId, assessmentSettings?.accountRevision, assessmentSettings?.hasKey]);
  const automaticGrading = assessmentSettings?.localZeroCost === true || workspaceProviders.some(provider =>
    provider.authorized && !provider.authorizationStale && provider.id === assessmentSettings?.activeProviderId &&
    provider.baseUrl === assessmentSettings.baseUrl && provider.model === assessmentSettings.model &&
    provider.protocol === assessmentSettings.protocol,
  );
  const canApproveGrading = Boolean(assessmentSettings?.hasKey && assessmentSettings.accountRevision);
  const [approvedScope, approveScope] = useState<string>();
  const items = sitting?.items ?? {};
  const { busy, error, queued: queuedOffline } = submitState;
  const setSubmitError = (msg: string) => setSubmitState(s => ({ ...s, error: msg }));
  const resetTiming = () => { timingRef.current = {}; activeTimerRef.current = null; };

  const reviewKey = `${paperId}:${submittedAttempt?.id ?? ''}:${submittedAttempt?.rev ?? ''}`;
  useEffect(() => (
    submittedAttempt?.id
      ? runAbortable(
          s => loadReviewActions(paperId, submittedAttempt.id, s),
          data => setReviewLoad({ key: reviewKey, data }),
          err => setReviewLoad({ key: reviewKey, error: formatLearnerError(err, '无法读取自评与申诉。') }),
        )
      : undefined
  ), [paperId, submittedAttempt?.id, reviewKey, reviewReload]);

  const review = reviewLoad?.key === reviewKey ? reviewLoad.data : undefined;
  const reviewError = reviewLoad?.key === reviewKey ? reviewLoad.error : undefined;
  const updateReview = (update: (data: WorkbookReviewActions) => WorkbookReviewActions) =>
    setReviewLoad(prev => (prev?.key === reviewKey && prev.data ? { key: reviewKey, data: update(prev.data) } : prev));

  const flaggedItems = new Set(sitting?.flaggedIds ?? []);
  const allQuestions = !submittedAttempt
    ? paper?.questions ?? []
    : submittedAttempt.questions ?? (typeof submittedAttempt.paperRev === 'number' && submittedAttempt.paperRev === paper?.revision
      ? paper.questions : []);
  const questions = !submittedAttempt ? filterFocused(allQuestions, sitting?.focusIds) : allQuestions;
  const total = questions.length;
  const current = questions[index];
  const formalCriteria = submittedAttempt?.formalAssessment?.criteria;
  const readingGroup = useMemo(() => {
    const group = readingGroupOf(questions, current?.id, formalCriteria);
    if (!group || singleQuestionOnly) return null;
    const chars = group.material.paragraphs.reduce((sum, p) => sum + p.text.length, 0);
    return chars >= 240 || group.material.paragraphs.length >= 3 ? group : null;
  }, [questions, current?.id, singleQuestionOnly, formalCriteria]);

  const feedbackByQuestion = new Map((submittedAttempt?.feedback ?? []).map(r => [r.questionId, r]));
  const assessmentByQuestion = new Map<string, WorkbookV2Assessment>((submittedAttempt?.assessments ?? []).map(r => [r.questionId, r]));
  const correctedItemIds = new Set(submittedAttempt?.correctedItemIds ?? []);
  const correctionItemIds = new Set(submittedAttempt?.correctionItemIds ?? []);
  const effectiveVerdict = (itemId: string) => {
    const appeal = own(review?.appeals, itemId);
    if (appeal?.status === 'resolved' && !appeal.stale) return appeal.resolution.verdict;
    return assessmentByQuestion.get(itemId)?.verdict ?? feedbackByQuestion.get(itemId)?.result;
  };

  const currentReviewVerdict = current ? effectiveVerdict(current.id) : undefined;
  const currentCorrected = current ? correctedItemIds.has(current.id) : false;
  const stuckEligible = Boolean(submittedAttempt && current && currentReviewVerdict === 'incorrect' && !currentCorrected);
  const activeItems = useMemo(() => (current && !checkingDraft ? [current.id] : []), [current, checkingDraft]);
  const presentation = useWorkbookPresentation(
    paperId, submittedAttempt ? submittedAttempt.paperRev : paper?.revision, activeItems,
    submittedAttempt ? {
      kind: 'question', attempt: submittedAttempt, recheckKey: stuckEligible ? 'incorrect' : '', generation: deletionGeneration,
    } : undefined,
  );
  const currentFeedback = current ? feedbackByQuestion.get(current.id) : undefined;
  const solutionEligible = currentFeedback?.expected != null &&
    !(typeof currentFeedback.expected === 'object' && currentFeedback.expected.kind === 'rubric');
  const solutionItems = submittedAttempt && solutionEligible && presentation.allowed ? activeItems : [];
  const solutionPresentation = useWorkbookPresentation(
    paperId, submittedAttempt?.paperRev, solutionItems,
    submittedAttempt ? { kind: 'solution', attempt: submittedAttempt } : undefined,
  );

  const clearPendingDraft = useCallback(() => {
    if (draftTimerRef.current !== null) { window.clearTimeout(draftTimerRef.current); draftTimerRef.current = null; }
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
    resetTiming();
    setSitting(null);
    setAttachmentWarning(false);
    setConfirmingDiscard(false);
    setPreSubmit(CLOSED_PRESUBMIT);
    attachments.resetAll();
  }, [paperId, clearPendingDraft, attachments.resetAll]);

  useEffect(() => {
    if (initialPaper?.id === paperId) { setPaper(initialPaper); return; }
    const cancel = runAbortable(
      s => loadPaper(paperId, s),
      loaded => { if (!loaded.id || loaded.id === paperId) setPaper(loaded); },
      caught => setLoadError(formatLearnerError(caught, '无法打开试卷。')),
    );
    return () => { cancel(); refreshAbortRef.current?.abort(); };
  }, [paperId, initialPaper]);

  useEffect(() => {
    if (!paper || !checkingDraft || !watermark.ready) return;
    let active = true;
    const params = new URLSearchParams(location.search);
    const requestedItem = params.get('item');
    const selected = paper.attempts?.find(a => a.id === params.get('attempt'));
    if (requestedItem && !selected?.questions?.some(q => q.id === requestedItem)) {
      setLoadError('这道原题当前无法打开。');
      return;
    }
    void (async () => {
      let recovered: Awaited<ReturnType<typeof recoverPaperDraft>>;
      try {
        recovered = await recoverPaperDraft(paperId, paper, deletionGeneration, () => active);
        if (!active) return;
        savedRaw.current = recovered.expectedRaw;
        if (recovered.invalidNotice) setDraftError('原草稿已失效。请核对当前试卷后重新作答。');
      } catch (failure) {
        if (active) setLoadError(formatLearnerError(failure, '无法恢复原草稿。'));
        return;
      }
      if (recovered.recoverable) {
        const rec = recovered.recoverable;
        timingRef.current = { ...(rec.timing ?? {}) };
        setSitting(rec);
        setAttachmentWarning(rec.hadAttachments === true && !rec.frozen);
        setIndex(Math.max(0, filterFocused(paper.questions, rec.focusIds).findIndex(q => q.id === rec.currentId)));
      }
      setSubmittedAttempt(selected ?? recovered.receivedAttempt ?? (!recovered.recoverable ? paper.attempts?.[0] : undefined) ?? null);
      if (requestedItem) {
        setIndex(Math.max(0, (selected?.questions ?? paper.questions ?? []).findIndex(q => q.id === requestedItem)));
        setFocusItemId(requestedItem);
      }
      setCheckingDraft(false);
    })();
    return () => { active = false; };
  }, [paper, paperId, checkingDraft, watermark.ready, deletionGeneration]);

  useEffect(() => {
    const off = listen(window, 'pagehide', () => { flushDraft(); });
    return () => { off(); flushDraft(); };
  }, [flushDraft]);
  useEffect(() => {
    if (!sitting || sameGeneration(sitting.requestId)) return;
    resetLocalSitting(savedRaw.current, sitting.requestId);
    setIndex(0);
    setDraftError('隐私记录已更新，原草稿已清除。');
  }, [deletionGeneration, sitting, resetLocalSitting]);
  useEffect(() => listen(window, 'storage', ev => {
    const event = ev as StorageEvent;
    if (event.key === draftStorageKey(paperId) && event.newValue !== savedRaw.current) {
      clearPendingDraft();
      setDraftError('另一窗口已更新草稿。请重新打开试卷继续。');
    }
  }), [paperId, clearPendingDraft]);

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
      return {
        requestId: submissionId(), revision: paper.revision ?? null, items: {},
        focusIds, flaggedIds: [], currentId: null, frozen: false, consentedIds: [],
      };
    } catch { setDraftError('暂时无法在此浏览器建立新草稿。'); return null; }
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

  const patchItem = (itemId: string, patch: Partial<ItemState>) => mutateSitting(draft => {
    presentation.witnessInput(itemId);
    const previous = draft.items[itemId] ?? emptyItem();
    const imported = !paper?.attempts?.length && previous.scratch === undefined ? priorScratch(paperId, itemId) : '';
    return {
      ...draft, currentId: itemId,
      items: { ...draft.items, [itemId]: { ...previous, ...(imported && { scratch: imported }), ...patch } },
    };
  });
  const answered = useMemo(
    () => new Set(questions.filter(
      q => (items[q.id]?.answer ?? '').trim() !== '' || (attachments.summariesByQuestion[q.id]?.done ?? 0) > 0,
    ).map(q => q.id)),
    [questions, items, attachments.summariesByQuestion],
  );
  const silent = paper?.sealedPractice || paper?.examMode;
  const visiblePitfalls = answered.size ? cachedPitfalls : cachedPitfalls?.filter(p => p.showBeforeAnswer);
  const toggleFlag = (itemId: string) => mutateSitting(draft => ({
    ...draft, currentId: itemId,
    flaggedIds: draft.flaggedIds.includes(itemId) ? draft.flaggedIds.filter(id => id !== itemId) : [...draft.flaggedIds, itemId],
  }));
  const modelGradingItems = questions.filter(q =>
    answered.has(q.id) && (q.kind === 'rubric' || (q.kind === 'bank' && q.requiresAssessmentConsent))
  );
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
    const prev = timingRef.current[running.itemId] ?? { ms: 0 };
    timingRef.current[running.itemId] = { ...prev, ms: prev.ms + Math.max(0, now - running.startedAt) };
    activeTimerRef.current = restart ? { itemId: running.itemId, startedAt: now } : null;
  }, []);
  useEffect(() => {
    if (checkingDraft || submittedAttempt || sitting?.frozen || !current) { flushActiveTiming(false); return; }
    const itemId = current.id;
    const start = () => {
      if (document.visibilityState === 'visible' && !activeTimerRef.current) {
        activeTimerRef.current = { itemId, startedAt: Date.now() };
      }
    };
    const pause = () => { flushActiveTiming(false); };
    const onVisibility = () => (document.visibilityState === 'visible' ? start() : pause());
    start();
    const offs = [
      listen(document, 'visibilitychange', onVisibility), listen(window, 'blur', pause),
      listen(window, 'focus', start), listen(window, 'pagehide', pause),
    ];
    return () => { flushActiveTiming(false); offs.forEach(off => off()); };
  }, [checkingDraft, submittedAttempt, sitting?.frozen, current?.id, flushActiveTiming]);
  useEffect(() => {
    if (!paper || silent || submittedAttempt || checkingDraft) {
      setCachedPitfalls(null);
      return;
    }
    let cancel = runAbortable(s => loadPreSubmitPitfalls(paperId, s), setCachedPitfalls, () => setCachedPitfalls(null));
    const refresh = () => {
      cancel();
      pendingCheck.current?.abort();
      setPreSubmit(CLOSED_PRESUBMIT);
      setCachedPitfalls(null);
      cancel = runAbortable(s => loadPreSubmitPitfalls(paperId, s), setCachedPitfalls);
    };
    const unsubscribe = subscribeProcessTraces(refresh);
    return () => {
      cancel();
      unsubscribe();
    };
  }, [paperId, paper?.id, paper?.revision, silent, submittedAttempt, checkingDraft]);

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
  useEffect(() => total <= 1 ? undefined : listen(window, 'keydown', ev => {
    const event = ev as KeyboardEvent;
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented || isImeComposing(event)) return;
    const t = event.target instanceof HTMLElement ? event.target : null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (event.key === 'ArrowLeft' && index > 0) { event.preventDefault(); go(index - 1, true); }
    else if (event.key === 'ArrowRight' && index < total - 1) { event.preventDefault(); go(index + 1, true); }
  }), [go, index, total]);

  async function submit(gradeWithModel = false, teaching = false) {
    if (!paper || paper.id !== paperId || !watermark.ready || attachments.lock.locked || submitLock.current || submittedAttempt ||
      attachmentWarning) return;
    if ((!sitting?.frozen && !answered.size) || !flushDraft()) return;
    const active = readDraft(savedRaw.current, paper);
    if (!active || active.requestId !== sitting?.requestId || draftRaw(paperId) !== savedRaw.current ||
      !sameGeneration(active.requestId)) return;
    if (!active.frozen) {
      const incomplete = findIncompleteNumericIndex(questions, active.items);
      if (incomplete >= 0) {
        setIndex(incomplete);
        setSubmitError(`第 ${incomplete + 1} 题的数值指数尚未写完，请补全后交卷。`);
        return;
      }
    }
    flushActiveTiming(false);
    const timingSnapshot = { ...timingRef.current };
    const consentedIds = gradeWithModel ? modelGradingIds : [];
    const assessmentDestination = gradeWithModel && !automaticGrading && assessmentSettings?.accountRevision
      ? {
          providerId: assessmentSettings.activeProviderId, baseUrl: assessmentSettings.baseUrl, model: assessmentSettings.model,
          protocol: assessmentSettings.protocol, accountRevision: assessmentSettings.accountRevision,
        }
      : undefined;
    if (!active.frozen && !saveSitting({ ...active, timing: timingSnapshot, consentedIds, frozen: true }, true)) return;
    const frozenRaw = savedRaw.current;
    const isCurrentSitting = () => draftRaw(paperId) === frozenRaw && sameGeneration(active.requestId);
    submitLock.current = true;
    setSubmitState({ busy: true, error: '', queued: false });
    try {
      const outcome = await dispatchFrozenAttempt({
        settleDisplays: presentation.settleDisplays,
        paperId, paper, questions, active: { ...active, timing: timingSnapshot },
        itemsByQuestion: attachments.itemsByQuestion, checkSnapshot: checkSnapshot.current,
        consentedIds, frozenRaw, isCurrentSitting, liveTiming: timingSnapshot,
        ...(assessmentDestination && { assessmentDestination }),
      });
      if (outcome.kind === 'ok') {
        let detail = outcome.paper;
        if (teaching && paper.revision) {
          try {
            // Only grant against the original submission. A later revocation must win over a delayed response.
            detail = await setAttemptTeaching(paperId, outcome.attempt.id, paper.revision, 1, true);
          } catch {
            setActionError('交卷成功，但没能确认读取权限。请刷新后核对开关。');
          }
        }
        justSubmitted.current = true;
        resetLocalSitting(null);
        setGraduation(outcome.paper.inhibitionGraduation);
        setSubmittedAttempt(detail.attempts?.find(a => a.id === outcome.attempt.id) ?? outcome.attempt);
        setPaper(detail);
        setIndex(0);
      } else if (outcome.kind === 'deleted') {
        resetLocalSitting(frozenRaw, active.requestId);
        setSubmitError('隐私记录已更新，原草稿已清除。');
      } else if (outcome.kind === 'unfreeze' && frozenRaw) {
        if (saveSitting({ ...active, frozen: false, requestId: submissionId() }, true)) {
          retireDraft(paperId, frozenRaw, active.requestId);
          setSubmitError(outcome.message);
        }
      } else if (outcome.kind === 'queued') {
        setSubmitState(s => ({ ...s, queued: true }));
        if (teaching) setSubmitError('联网交卷后，请在结果页开启同伴读取权限。');
      }
      else if (outcome.kind === 'error') {
        setSubmitError(outcome.cause !== undefined ? formatLearnerError(outcome.cause, outcome.message) : outcome.message);
      }
    } finally {
      submitLock.current = false;
      setSubmitState(s => ({ ...s, busy: false }));
    }
  }

  useEffect(() => {
    setPreSubmit(CLOSED_PRESUBMIT);
    checkSnapshot.current = null;
    return () => { pendingCheck.current?.abort(); };
  }, [paperId, sitting?.requestId, submittedAttempt?.id]);

  useEffect(() => {
    if (!submitState.queued || !sitting) return;
    const reqId = sitting.requestId;
    const onQueueChange = (detail: unknown) => {
      const ev = detail && typeof detail === 'object' ? (detail as Partial<OutboxReplayEvent>) : null;
      if (ev?.kind !== 'replayed' || ev.commandKind !== 'paper' || ev.paperId !== paperId || ev.requestId !== reqId) return;
      const next = ev.receipt as unknown as WorkbookV2Detail | undefined;
      const attempt = next?.attempts?.find(a => a.requestId === reqId);
      if (!next || !attempt) return;
      justSubmitted.current = true;
      resetLocalSitting(savedRaw.current, reqId);
      setSubmitState(IDLE_SUBMIT);
      setSubmittedAttempt(attempt);
      setPaper(next);
      setIndex(0);
    };
    const unsubscribe = subscribeQueueChanged(onQueueChange);
    return () => unsubscribe();
  }, [submitState.queued, sitting, paperId]);
  const snapshotAnswers = () => new Map(questions.map(q => [q.id, items[q.id]?.answer ?? '']));
  const closeSubmitCard = () => {
    pendingCheck.current?.abort();
    pendingCheck.current = null;
    setPreSubmit(prev => ({ ...prev, open: false, loading: false }));
  };
  function beginSubmit() {
    if (sitting?.frozen) { void submit(); return; }
    if (!sitting || !answered.size || busy || preSubmit.open) return;
    flushActiveTiming(true);
    const initialAnswers = snapshotAnswers();
    const openWith = (pitfalls: readonly PreSubmitPitfall[], unavailable = false) => {
      if (pitfalls.length) checkSnapshot.current ??= initialAnswers;
      setPreSubmit({ open: true, loading: false, unavailable, pitfalls });
    };
    setSubmitError('');
    setActionError('');
    if (silent) {
      openWith([]);
      return;
    }
    if (cachedPitfalls !== null) { openWith(cachedPitfalls); return; }
    const controller = new AbortController();
    pendingCheck.current = controller;
    setPreSubmit({ open: true, loading: true, unavailable: false, pitfalls: [] });
    const finish = (pitfalls: readonly PreSubmitPitfall[], unavailable = false) => {
      if (controller.signal.aborted) return;
      pendingCheck.current = null;
      openWith(pitfalls, unavailable);
    };
    void loadPreSubmitPitfalls(paperId, controller.signal).then(
      pitfalls => {
        if (!controller.signal.aborted) setCachedPitfalls(pitfalls);
        finish(pitfalls);
      },
      failure => finish([], !(failure instanceof ApiError && failure.status === 404)),
    );
  }
  function startRedo(focusIds: string[]) {
    setGraduation(undefined);
    const next = newSitting(focusIds);
    if (!next || !saveSitting(next, true)) return;
    resetTiming();
    setIndex(0);
    setSubmitState(IDLE_SUBMIT);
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
    setGraduation(undefined);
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
    setSubmitState(IDLE_SUBMIT);
    const latest = paper?.attempts?.[0];
    if (latest) selectAttempt(latest);
    else setIndex(0);
  }

  const jumpToQuestion = (itemId: string) => {
    const nextIndex = questions.findIndex(q => q.id === itemId);
    if (nextIndex < 0) return;
    go(nextIndex);
    setFocusItemId(itemId);
    setMaterialFocus(null);
  };
  const applyLoadedPaper = useCallback((next: WorkbookV2Detail) => {
    setPaper(next);
    setSubmittedAttempt(prev => (prev && next.attempts?.find(a => a.id === prev.id)) ?? next.attempts?.[0] ?? null);
  }, []);
  const isAttemptGradingQueued = (attempt?: WorkbookV2Attempt | null) =>
    attempt?.formalAssessment?.state === 'queued' || attempt?.legacyAssessmentQueued === true;
  const waitingForGrade = isAttemptGradingQueued(submittedAttempt) ? submittedAttempt?.id : undefined;
  useEffect(() => {
    if (!waitingForGrade) return;
    const controller = new AbortController();
    const delays = [1000, 2000, 4000, 8000, 15000, 30000];
    let timer: ReturnType<typeof setTimeout>;
    function schedule(index: number) {
      if (controller.signal.aborted || index >= delays.length) return;
      timer = setTimeout(async () => {
        const next = await loadPaper(paperId, controller.signal).catch(() => undefined);
        if (controller.signal.aborted) return;
        const nextAttempt = next?.attempts?.find(attempt => attempt.id === waitingForGrade);
        if (next) applyLoadedPaper(next);
        if (!next || isAttemptGradingQueued(nextAttempt)) {
          schedule(index + 1);
        }
      }, delays[index]);
    }
    schedule(0);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [paperId, waitingForGrade, deletionGeneration, applyLoadedPaper]);
  async function refreshPaper() {
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    const next = await loadPaper(paperId, controller.signal);
    if (!controller.signal.aborted) applyLoadedPaper(next);
  }
  async function runReviewAction(
    kind: ReviewAction, itemId: string, task: () => Promise<void>, onError: (caught: unknown) => string,
  ) {
    if (!submittedAttempt || busyAction) return;
    setActionError('');
    setBusyAction({ kind, itemId });
    try { await task(); } catch (caught: unknown) { setActionError(onError(caught)); } finally { setBusyAction(null); }
  }
  const scope = JSON.stringify([reviewKey, selectedRoute(assessmentSettings), assessmentSettings?.accountRevision, deletionGeneration]);
  const grading = useRubricGrading(scope);
  const destination = assessmentSettings && {
    model: assessmentSettings.model, baseUrl: assessmentSettings.baseUrl, scope,
    authorized: automaticGrading || approvedScope === scope,
  };
  const handleAssess = (ids: string[]) => {
    if (!submittedAttempt || !assessmentSettings) return;
    void runReviewAction('assess', ids[0]!, async () => {
      if (!assessmentSettings.localZeroCost) approveScope(scope);
      refreshAbortRef.current?.abort();
      await grading.run(ids, assessmentSettings, paperId, submittedAttempt, update => {
        setSubmittedAttempt(prev => prev && update(prev));
        setPaper(prev => prev?.attempts ? { ...prev, attempts: prev.attempts.map(update) } : prev);
      });
    }, caught => formatLearnerError(caught, '批改没有完成。'));
  };
  const handleRecheckCritique = (itemId: string, checkId: string, revisedAnswer: string) => {
    if (!submittedAttempt || !assessmentSettings) return;
    const route = selectedRoute(assessmentSettings);
    void runReviewAction('recheck', itemId, async () => {
      applyLoadedPaper(await recheckCritique(paperId, submittedAttempt.id, {
        requestId: requestId(), questionId: itemId, checkId, revisedAnswer, consent: 'send-question-answer-rubric',
        providerBaseUrl: assessmentSettings.baseUrl, ...(route ? { route } : {}),
      }));
    }, caught => formatLearnerError(caught, '单点复核没有完成。'));
  };
  const handleRepair = (itemId: string, repairedStepIndex: number, revisedStepText: string) => {
    const attemptRev = submittedAttempt?.rev;
    if (!submittedAttempt || !attemptRev) return;
    void runReviewAction('repair', itemId, async () => {
      const result = await repairStep(paperId, submittedAttempt.id, {
        requestId: submissionId(), attemptRev, itemId, repairedStepIndex, revisedStepText,
      });
      const update = (attempt: WorkbookV2Attempt) => {
        if (attempt.id !== result.parentSubmissionId || attempt.rev !== result.parentSubmissionRev) return attempt;
        const corrected = new Set(attempt.correctedItemIds);
        if (result.correctionVerdict === 'correct') corrected.add(itemId);
        else corrected.delete(itemId);
        return {
          ...attempt, correctedItemIds: [...corrected],
          stepVerdicts: { ...attempt.stepVerdicts, [itemId]: result.stepVerdicts },
        };
      };
      setSubmittedAttempt(prev => prev && update(prev));
      setPaper(prev => prev?.attempts ? { ...prev, attempts: prev.attempts.map(update) } : prev);
    }, caught => deletedSubmission(caught)
      ? '隐私记录已更新，请重新打开原作答。' : formatLearnerError(caught, '单步修补没有完成，请重试。'));
  };
  const handleCorrect = (itemId: string, attemptRev: number, reflection: CorrectionReflection) => {
    if (!submittedAttempt) return;
    void runReviewAction('correct', itemId, async () => {
      await markCorrected(paperId, submittedAttempt.id, { requestId: submissionId(), attemptRev, itemId, ...reflection });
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

  const rawAnchors = current && formalCriteria
    ? formalCriteria.filter(c => c.itemId === current.id).flatMap(c => [...(c.materialAnchors ?? [])]) : [];
  const currentMaterialAnchors = rawAnchors.length ? rawAnchors : undefined;
  const jumpToMaterial = (anchor: WorkbookMaterialAnchor) => setMaterialFocus(prev => ({
    ...anchor, paragraphId: readingGroup?.anchorIds.get(anchor) ?? anchor.paragraphId, nonce: (prev?.nonce ?? 0) + 1,
  }));
  const retryIds = submittedAttempt && paper
    ? paper.questions.filter(q => isMistake(effectiveVerdict(q.id))).map(q => q.id) : [];

  const mode: 'sitting' | 'review' = paper && !checkingDraft && !submittedAttempt ? 'sitting' : 'review';
  useEffect(() => {
    if (typeof window === 'undefined') return;
    setDeskLensSpoilerShield(mode === 'sitting'
      ? { active: true, label: '还没交卷', reason: '同伴侧栏只给提示，不直接透答案' }
      : { active: false });
    return () => { setDeskLensSpoilerShield({ active: false }); };
  }, [mode]);

  const draft = current && items[current.id];
  const cueItem = !silent && !submittedAttempt && !checkingDraft && presentation.allowed && !sitting?.frozen &&
    !preSubmit.open && (draft?.answer.trim() || draft?.scratch?.trim()) ? current?.id : undefined;
  const cueKey = JSON.stringify([paperId, paper?.revision, cueItem, sitting?.requestId, deletionGeneration]);
  useEffect(() => {
    setCue(undefined);
    const rev = paper?.revision;
    if (!cueItem || !rev) return;
    return runAbortable(
      signal => loadPreSubmitCue(paperId, rev, cueItem, signal),
      result => {
        if (result?.itemId === cueItem && result.justGraduated === false) setCue({ key: cueKey, text: result.text });
      },
    );
  }, [paperId, paper?.revision, cueItem, cueKey]);
  useEffect(() => { setGraduation(undefined); }, [deletionGeneration]);

  const currentMistake = Boolean(submittedAttempt && current && isMistake(currentReviewVerdict));
  const currentConceptId = current?.conceptIds?.[0] ?? currentFeedback?.dualBacktrace?.target?.conceptIds?.[0];
  useEffect(() => {
    if (!currentMistake) { setFaultPattern(null); return; }
    return runAbortable(
      s => loadFaultPatterns(currentConceptId, s),
      res => setFaultPattern(res.patterns[0] ?? null),
      () => setFaultPattern(null),
    );
  }, [currentMistake, currentConceptId, current?.id]);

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
  const currentSubmittedAnswer = typeof rawAnswer === 'string' || typeof rawAnswer === 'number' || rawAnswer === null
    ? rawAnswer : undefined;
  const waitingForSolution = solutionEligible && (!presentation.allowed || !solutionPresentation.allowed);
  const reviewFeedback = currentFeedback && waitingForSolution
    ? { ...currentFeedback, expected: null, explanation: null } : currentFeedback;
  const currentFormal = submittedAttempt?.formalAssessment;
  const formalChecks = currentFormal?.receipts?.filter(receipt => receipt.itemId === current?.id)
    .flatMap(receipt => receipt.checks ?? []) ?? [];
  const formalReason = currentFormal?.result?.outcomes.find(outcome =>
    outcome.itemId === current?.id && ['pending', 'blocked', 'ungradable', 'insufficient-evidence'].includes(outcome.state),
  )?.reason;
  const currentAssessment = current ? assessmentByQuestion.get(current.id) : undefined;
  const pendingIds = submittedAttempt && destination ? questions.filter(q => {
    const answer = feedbackByQuestion.get(q.id)?.answer;
    const assessment = assessmentByQuestion.get(q.id);
    const appeal = own(review?.appeals, q.id);
    return q.kind === 'rubric' && typeof answer === 'string' && answer.trim() &&
      !formalCriteria?.some(c => c.itemId === q.id) && !(appeal?.status === 'resolved' && !appeal.stale) &&
      (!assessment || (!assessment.critique && assessment.verdict === 'pending'));
  }).map(q => q.id) : [];
  const sendableIds = pendingIds.filter(id => !grading.errors.get(id)?.unknown);
  const currentAssessEligible = Boolean(current && sendableIds.includes(current.id));
  // 正式评分可判定纯照片失分，原始反馈仍可能是 pending。订正资格以宿主核验后的题位为准。
  const currentCorrection = submittedAttempt && current && correctionItemIds.has(current.id) && typeof submittedAttempt.rev === 'number'
    ? { attemptRev: submittedAttempt.rev, recorded: currentCorrected } : undefined;
  const handleDeferCurrent = () => {
    if (!current || submittedAttempt || sitting?.frozen) return;
    if (!flaggedItems.has(current.id)) toggleFlag(current.id);
    if (total > 1) {
      const nextUnanswered = questions.findIndex((q, i) => i > index && !answered.has(q.id));
      go(nextUnanswered >= 0 ? nextUnanswered : (index + 1) % total, true);
    }
  };
  const openBacktraceInLens = () => {
    if (!current || !submittedAttempt || typeof window === 'undefined') return;
    const mistakeSummary = currentFeedback?.dualBacktrace?.similarMistakes?.[0]?.inference.mechanismSummary ?? currentAssessment?.feedback;
    openDeskLens('backtrace', {
      title: `第 ${index + 1} 题 · 历史练习对照`, paperId, itemId: current.id, attemptId: submittedAttempt.id,
      prompt: current.prompt.replace(/\s+/g, ' ').trim().slice(0, 180),
      ...(currentConceptId ? { conceptId: currentConceptId } : {}),
      ...(faultPattern ? { conceptTitle: faultPattern.conceptTitle, anchorText: faultPattern.anchor.tenSecondCheck } : {}),
      ...(mistakeSummary ? { mistakeSummary } : {}),
    });
  };
  const submissionBlocked =
    !watermark.ready || attachments.lock.locked || busy || attachmentWarning || (!sitting?.frozen && !answered.size);

  const activeCard = current ? (
    <FocusedQuestionCard
      stuckReorientation={stuckEligible ? presentation.stuckReorientation : undefined}
      key={submittedAttempt ? `${reviewKey}:${current.id}` : `${paperId}:${current.id}`}
      paperId={paperId} paperRev={submittedAttempt ? (submittedAttempt.paperRev ?? paper.revision) : paper.revision}
      index={index} total={total} question={current} answer={submittedAttempt ? '' : currentItem.answer}
      onAnswer={submittedAttempt ? () => {} : (itemId, nextAnswer) => patchItem(itemId, { answer: nextAnswer })}
      attachmentController={attachments} frozenTextOnly={presentation.frozenTextAllowed && !presentation.allowed}
      hintLadder={waitingForSolution ? undefined : paper.hintLadders?.[current.id]}
      masterFirst30s={waitingForSolution ? undefined : paper.masterFirst30s?.[current.id]}
      onCite={onCiteToCompanion} hideSharedMaterial={readingGroup !== null} submitted={Boolean(submittedAttempt)}
      disabled={submittedAttempt ? true : busy || !watermark.ready || sitting?.frozen === true}
      {...(submittedAttempt ? {
        graduation: !silent && graduation?.attemptId === submittedAttempt.id && graduation.itemId === current.id
          ? graduation.text : undefined,
        stepVerdicts: own(submittedAttempt.stepVerdicts, current.id),
        repairBusy: busyAction !== null,
        onRepairStep: submittedAttempt.rev
          ? (index: number, text: string) => handleRepair(current.id, index, text) : undefined,
        onCorrection: () => void refreshPaper().catch(() => setActionError('暂时无法刷新卷面，请稍后再试。')),
        reviewAttachments: submittedAttempt.questionAttachments?.[current.id], feedback: reviewFeedback,
        submittedAnswer: currentSubmittedAnswer, savedTakeaway: savedTakeaways[current.id],
        onSavedTakeawayChange: (id: string, next: SavedTakeawayState | null) => setSavedTakeaways(p => ({ ...p, [id]: next })),
        attemptId: submittedAttempt.id, attemptRev: submittedAttempt.rev, assessment: currentAssessment,
        assessEligible: currentAssessEligible && !busyAction,
        onAssess: currentAssessEligible ? () => handleAssess([current.id]) : undefined,
        assessmentDetails: formalChecks.length ? <AssessmentChecks checks={formalChecks} /> : undefined,
        assessmentStatus: formalReason ? assessmentNote(formalReason) : undefined,
        onRecheckCritique: currentAssessment?.critique && assessmentSettings
          ? (checkId: string, revisedAnswer: string) => handleRecheckCritique(current.id, checkId, revisedAnswer)
          : undefined,
        critiqueRecheckBusy: busyAction?.kind === 'recheck' && busyAction.itemId === current.id,
        assessmentDestination: destination,
        correction: currentCorrection, correctionBusy: busyAction?.kind === 'correct' && busyAction.itemId === current.id,
        onCorrect: currentCorrection ? note => handleCorrect(current.id, currentCorrection.attemptRev, note) : undefined,
        reviewActions: review ? {
          paperId, attemptId: submittedAttempt.id, itemId: current.id, suggestPartial: currentReviewVerdict === 'partial',
          self: own(review.selfEvaluations, current.id), appeal: own(review.appeals, current.id),
          onSelf: value => updateReview(d => ({ ...d, selfEvaluations: { ...d.selfEvaluations, [current.id]: value } })),
          onAppeal: value => {
            updateReview(d => ({ ...d, appeals: { ...d.appeals, [current.id]: value } }));
            if (value.status === 'resolved') void refreshPaper().catch(() => setActionError('复核结论已保存，卷面刷新失败。'));
          },
        } : undefined,
        criteria: formalCriteria?.filter(c => c.itemId === current.id), materialAnchors: currentMaterialAnchors,
        onJumpToMaterial: jumpToMaterial, materialFocus: readingGroup ? null : materialFocus,
      } : {
        preSubmitCue: cue?.key === cueKey ? cue.text : undefined, cueMount,
        l0Source: (l0Sources ?? paper.l0Sources)?.[current.id], openedHint: openedHints[current.id],
        onOpenedHintChange: (id: string, next: OpenedHintState) => setOpenedHints(p => ({ ...p, [id]: next })),
        scratch: currentItem.scratch ?? (!paper.attempts?.length ? priorScratch(paperId, current.id) : ''),
        onScratchChange: (value: string) => patchItem(current.id, { scratch: value }),
        assessmentConsent: sitting?.frozen ? sitting.consentedIds?.includes(current.id) === true : !gradingExceptions.includes(current.id),
        onAssessmentConsent: (value: boolean) => includeInModelGrading(current.id, value), onDefer: handleDeferCurrent,
      })}
    />
  ) : null;

  const statusLine = (msg: string | undefined, fallback: string, idleClass: string, onRetry: () => void) => (
    <p className={msg ? 'wbv2-error' : idleClass} role={msg ? 'alert' : 'status'}>
      {msg ?? fallback}{msg && <button type="button" className="wbv2-jump" onClick={onRetry}>重试</button>}
    </p>
  );

  const content = (
    <div className="wbv2-content">
      <WorkbookHeader
        paperId={paperId} paper={paper} sitting={sitting} submittedAttempt={submittedAttempt} currentId={current?.id}
        answeredCount={answered.size} total={total} singleQuestionOnly={singleQuestionOnly} busy={busy}
        gradingProgress={grading.progress}
        preSubmitOpen={preSubmit.open} busyAction={Boolean(busyAction)} watermarkReady={watermark.ready} retryIds={retryIds}
        printHref={printHref} reviewHeadingRef={reviewHeading} onSelectAttempt={selectAttempt}
        onRequestDiscard={() => setConfirmingDiscard(true)} onStartRedo={startRedo} onJumpToQuestion={jumpToQuestion}
        onRefreshPaper={() => void refreshPaper().catch(() => setActionError('暂时无法刷新批改进度。'))}
        onContinueDraft={() => {
          if (!sitting) return;
          setConfirmingDiscard(false);
          setSubmittedAttempt(null);
          setIndex(Math.max(0, filterFocused(paper.questions, sitting.focusIds).findIndex(q => q.id === sitting.currentId)));
          setPaperUrlAttempt();
        }}
      />
      {submittedAttempt && !paper.sealedPractice && (
        <AttemptUses key={`${reviewKey}:${paper.revision}`} paperId={paperId} paperRev={paper.revision}
          attempt={submittedAttempt} disabled={Boolean(busyAction) || busy}
          onRefresh={() => void runReviewAction('teaching', submittedAttempt.id, refreshPaper, () => '请联网后刷新卷面。')}
          onChange={(kind, enabled) => void runReviewAction(kind, submittedAttempt.id, async () => {
            if (!paper.revision || !submittedAttempt.rev) return;
            refreshAbortRef.current?.abort();
            try {
              if (kind === 'teaching') {
                await setAttemptTeaching(paperId, submittedAttempt.id, paper.revision, submittedAttempt.rev, enabled);
              } else {
                await setAttemptResearch(paperId, submittedAttempt.id, submittedAttempt.rev, enabled);
              }
            } finally {
              await refreshPaper();
            }
          }, () => '用途变更未能确认，请核对最新状态后再决定。')} />
      )}
      {destination && (sendableIds.length > 0 || grading.progress) && total > 1 && !singleQuestionOnly && (
        <AssessTrigger key={scope} destination={destination}
          progress={grading.progress} count={sendableIds.length} onAssess={() => handleAssess(sendableIds)} />
      )}
      {destination?.authorized && grading.errors.size > 0 && questions.map((question, order) => {
        const failure = grading.errors.get(question.id);
        if (!failure || !pendingIds.includes(question.id)) return null;
        return (
          <div className="wbv2-error" key={question.id} role="alert">
            {formatGradingErrorMessage(order, failure.message)}{' '}
            <Button variant="text" size="sm" disabled={Boolean(busyAction)}
              onClick={() => failure.unknown
                ? void runReviewAction('assess', question.id, refreshPaper, () => '请联网后刷新卷面。')
                : handleAssess([question.id])}>
              {failure.unknown ? '刷新批改结果' : `重试第 ${order + 1} 题`}
            </Button>
          </div>
        );
      })}
      {submittedAttempt && !singleQuestionOnly && !paper.sealedPractice && total > 1 && (
        <ExamPacingMirrorCard key={reviewKey} paperId={paperId} attempt={submittedAttempt} onChange={refreshPaper} />
      )}
      {draftError && (
        <Banner tone="danger" action={<Button variant="text" size="sm" onClick={onReload}>{singleQuestionOnly ? '重试' : '重新打开'}</Button>}>
          {draftError}
        </Banner>
      )}
      {confirmingDiscard && (
        <Banner tone="amber" action={<>
          <Button variant="danger" size="sm" onClick={discardSitting}>确认放弃</Button>
          <Button variant="text" size="sm" onClick={() => setConfirmingDiscard(false)}>保留草稿</Button>
        </>}>放弃后，本次未交卷的内容将被清除。</Banner>
      )}
      {attachmentWarning && !submittedAttempt && (
        <Banner tone="info" action={<Button variant="text" size="sm" onClick={() => setAttachmentWarning(false)}>已核对</Button>}>
          这次作答曾添加手写图，刷新后需要重新选择图片。
        </Banner>
      )}
      {total === 0 && submittedAttempt && <p className="wbv2-confirm-text" role="status">这次作答的原卷题面暂时无法打开。</p>}
      {!singleQuestionOnly && total > 1 && (
        <WorkbookQuestionNav questions={questions} index={index} submitted={Boolean(submittedAttempt)} answered={answered}
          flaggedItems={flaggedItems} correctedItemIds={correctedItemIds} summariesByQuestion={attachments.summariesByQuestion}
          scoreOf={id => assessmentByQuestion.get(id)?.score} verdictOf={effectiveVerdict} onGo={go} />
      )}
      {!submittedAttempt && !singleQuestionOnly && !paper.sealedPractice && total > 1 &&
        !sitting?.focusIds?.length && !answered.size && index === 0 && <PacingOpeningReminder paperId={paperId} />}
      {current && (
        <>
          {(presentation.error || (!presentation.allowed && !presentation.frozenTextAllowed)) && (
            <Banner tone={presentation.error ? 'danger' : 'info'}
              action={presentation.error ? <Button variant="text" size="sm" onClick={presentation.retry}>重试</Button> : undefined}>
              {presentation.error ?? '正在准备题面…'}
            </Banner>
          )}
          <QuestionPresentation value={presentation.questionPermit}>
            {(presentation.allowed || presentation.frozenTextAllowed) && (
              <ErrorBoundary scope="card" resetKey={`${paperId}:${current.id}`} title="这道题暂时无法显示">
                {readingGroup && presentation.allowed ? (
                  <ReadingWorkspace
                    key={`reading:${submittedAttempt ? reviewKey : paperId}:${readingGroup.key}`} group={readingGroup}
                    currentId={current.id} submitted={Boolean(submittedAttempt)} answered={answered} onJump={jumpToQuestion}
                    verdictOf={qId => (submittedAttempt ? verdictTone(effectiveVerdict(qId)) : undefined)}
                    {...(submittedAttempt ? { onOpenQuestion: jumpToQuestion } : {})} focus={submittedAttempt ? materialFocus : null}
                  >{activeCard}</ReadingWorkspace>
                ) : activeCard}
              </ErrorBoundary>
            )}
          </QuestionPresentation>
          {submittedAttempt && presentation.allowed && !review && statusLine(
            reviewError, '正在读取自评与申诉…', 'wbv2-confirm-text', () => { setReviewLoad(undefined); reloadReview(c => c + 1); },
          )}
          {submittedAttempt && solutionEligible && !solutionPresentation.allowed && presentation.allowed && statusLine(
            solutionPresentation.error, '正在准备参考答案与解析…', 'wbv2-attach-note info', solutionPresentation.retry,
          )}
          {currentMistake && submittedAttempt && presentation.allowed && (
            <Disclosure className="wbv2-more-review" variant="card" summary="更多复盘方式">
              <MistakeVariantBar key={`${submittedAttempt.id}:${current.id}`} paperId={paperId} attemptId={submittedAttempt.id}
                attemptRev={submittedAttempt.rev} questionId={current.id} questionIndex={index} questionPrompt={current.prompt}
                onCite={onCiteToCompanion} onNavigate={onNavigateQuestion} />
              <div className="wbv2-variant-row">
                <Button variant="tonal" size="sm" onClick={openBacktraceInLens}>在同伴侧栏查看历史回溯</Button>
              </div>
              <WorkbookBacktraceReview key={`${reviewKey}:${current.id}:${deletionGeneration}`} open={backtraceOpen}
                onOpen={() => setBacktraceOpen(true)} onClose={() => setBacktraceOpen(false)} paperId={paperId}
                questionId={current.id} questionNumber={index + 1} attemptId={submittedAttempt.id}
                onCite={onCiteToCompanion} onNavigateQuestion={onNavigateQuestion} />
            </Disclosure>
          )}
        </>
      )}
      {!silent && !submittedAttempt && !preSubmit.open && visiblePitfalls && visiblePitfalls.length > 0 && (
        <aside className="wbv2-pitfall-strip" aria-label="卷前防踩坑提醒">
          <p className="wbv2-pitfall-head">卷前防踩坑提醒（无剧透，可直接交卷）</p>
          <ul className="wbv2-pitfall-list">
            {visiblePitfalls.map(pitfall => (
              <li key={pitfall.text}>
                <span>{pitfall.text}</span>
                {pitfall.anchors.map(anchor => (
                  <Button key={anchor.itemId} variant="text" size="sm" onClick={() => {
                    checkSnapshot.current ??= snapshotAnswers();
                    jumpToQuestion(anchor.itemId);
                  }}>第 {anchor.number} 题</Button>
                ))}
              </li>
            ))}
          </ul>
        </aside>
      )}
      {preSubmit.open && !submittedAttempt && (
        <WorkbookSubmitConfirm answeredCount={answered.size} total={total} loading={preSubmit.loading}
          unavailable={preSubmit.unavailable} pitfalls={preSubmit.pitfalls} modelGradingIdsCount={modelGradingIds.length}
          automaticGrading={automaticGrading} canApproveGrading={canApproveGrading}
          modelGradingTotal={modelGradingItems.length} modelName={assessmentSettings?.model} submissionBlocked={submissionBlocked}
          onJumpToItem={itemId => { closeSubmitCard(); jumpToQuestion(itemId); }}
          offerTeaching={!paper.sealedPractice && Boolean(paper.revision)}
          onSubmit={(gradeWithModel, teaching) => { closeSubmitCard(); void submit(gradeWithModel, teaching); }}
          onBackToBlank={() => {
            closeSubmitCard();
            const blank = questions.find(q => !answered.has(q.id));
            if (blank) jumpToQuestion(blank.id);
          }} />
      )}
      {submittedAttempt && actionError && <p className="wbv2-error" role="alert">{actionError}</p>}
    </div>
  );

  return (
    <div className="wbv2">
      {content}
      {!submittedAttempt && (
        <WorkbookBottomDock cueMount={setCueMount} questions={questions} currentId={current?.id} index={index} total={total}
          lock={attachments.lock} queuedOffline={queuedOffline} error={error} frozen={sitting?.frozen === true} busy={busy}
          watermarkNotice={watermark.notice} flagged={Boolean(current && flaggedItems.has(current.id))}
          submissionBlocked={submissionBlocked} preSubmitOpen={preSubmit.open}
          onGo={go} onToggleFlag={toggleFlag} onBeginSubmit={beginSubmit} />
      )}
    </div>
  );
}

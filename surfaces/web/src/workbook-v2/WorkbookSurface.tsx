import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { deletedSubmission, requestId, submissionId, type Settings } from '../api.ts';
import { forTask, selectedRoute } from '../model-route.ts';
import type { Resource } from '../workspace.tsx';
import { QuestionPresentation, useWorkbookPresentation } from '../workbook-presentation.tsx';
import { useDraftWatermark } from '../draft-watermark.tsx';
import { bindDeletionWatermark, observedDeletionWatermark, subscribeDeletionWatermark } from '../deletion-watermark.ts';
import { freezeSubmission, readFrozenSubmission } from '../workbook-submission.ts';
import { enqueue } from '../offline-queue.ts';
import { parseStructuredBankAnswerRows } from '../shared/safe-values.ts';
import { assessmentConsentFor, draftRaw, draftStorageKey, emptyItem, priorScratch, readDraft, retireDraft, sameGeneration, writeDraft, type ItemState, type SittingDraft } from './sitting-draft.ts';
import { ApiError, assessRubric, isNotFound, loadPaper, loadPreSubmitPitfalls, loadReviewActions, markCorrected, submitAttempt } from './api.ts';
import type {
  CompanionCitation,
  DualBacktraceResult,
  FocusedQuestion,
  L0Source,
  OpenedHintState,
  PreSubmitPitfall,
  QuestionAttachmentsPayload,
  SavedTakeawayState,
  WorkbookReviewActions,
  WorkbookV2Assessment,
  WorkbookV2Attempt,
  WorkbookV2Detail,
  WorkbookMaterialAnchor,
} from './types.ts';
import { usePaperAttachments } from './QuestionAttachmentUploader.tsx';
import { FocusedQuestionCard } from './FocusedQuestionCard.tsx';
import { ErrorBoundary } from '../ui/ErrorBoundary';
import { isImeComposing } from '../ui/ime';
import { ExamTimeValueBar } from './ExamTimeValueBar.tsx';
import { DualBacktraceDrawer } from './DualBacktraceDrawer.tsx';
import { MistakeVariantBar } from './MistakeVariantBar.tsx';
import { ReadingWorkspace, readingGroupOf, type MaterialFocus } from './ReadingWorkspace.tsx';
import { PdfExportButton } from './PdfExportReturnControls.tsx';
import { AdversarialPracticeCard } from '../adversarial-practice.tsx';
import { Banner, Button, Chip, Disclosure, EmptyState, FloatingToolbar, LoadingIndicator } from '../ui';

type WorkbookSitting = SittingDraft & { assessmentExcludedIds?: string[] };

export function WorkbookSurface({
  paperId,
  initialPaper,
  l0Sources,
  dualBacktraceByQuestion,
  onCiteToCompanion,
  onNavigateQuestion,
  modelSettings,
  printHref,
  singleQuestionOnly = false,
}: {
  paperId: string;
  initialPaper?: WorkbookV2Detail | undefined;
  l0Sources?: Record<string, L0Source> | undefined;
  dualBacktraceByQuestion?: Record<string, DualBacktraceResult> | undefined;
  onCiteToCompanion?: ((citation: CompanionCitation) => void) | undefined;
  onNavigateQuestion?: ((href: string) => void) | undefined;
  modelSettings?: Resource<Settings> | undefined;
  printHref?: string | undefined;
  singleQuestionOnly?: boolean | undefined;
}) {
  const [paper, setPaper] = useState<WorkbookV2Detail | null>(() => initialPaper ?? null);
  const [loadError, setLoadError] = useState('');
  const [loadVersion, setLoadVersion] = useState(0);
  const [index, setIndex] = useState(0);
  const [sitting, setSitting] = useState<WorkbookSitting | null>(null);
  const [draftError, setDraftError] = useState('');
  const [checkingDraft, setCheckingDraft] = useState(true);
  const [attachmentWarning, setAttachmentWarning] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [confirmingSubmit, setConfirmingSubmit] = useState(false);
  const [preSubmit, setPreSubmit] = useState<readonly PreSubmitPitfall[]>([]);
  const checkSnapshot = useRef<ReadonlyMap<string, string> | null>(null);
  const [preSubmitLoading, setPreSubmitLoading] = useState(false);
  const [preSubmitUnavailable, setPreSubmitUnavailable] = useState(false);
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
  const [assessingItem, setAssessingItem] = useState<string | null>(null);
  const [correctingItem, setCorrectingItem] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [backtraceOpen, setBacktraceOpen] = useState(false);

  const savedRaw = useRef<string | null>(null);
  const pendingDraftRef = useRef<{ paperId: string; draft: WorkbookSitting } | null>(null);
  const draftTimerRef = useRef<number | null>(null);
  const submitLock = useRef(false);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const submitConfirmation = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLDivElement>(null);
  const justSubmitted = useRef(false);
  const activePaperIdRef = useRef(paperId);
  activePaperIdRef.current = paperId;
  const refreshAbortRef = useRef<AbortController | null>(null);

  const watermark = useDraftWatermark();
  const deletionGeneration = useSyncExternalStore(subscribeDeletionWatermark, observedDeletionWatermark);
  const attachments = usePaperAttachments(paperId);
  const assessmentSettings = modelSettings?.data && forTask(modelSettings.data, 'assessment');
  const items = sitting?.items ?? {};

  const reviewAttemptId = submittedAttempt?.id;
  const reviewKey = `${paperId}:${reviewAttemptId ?? ''}:${submittedAttempt?.rev ?? ''}`;
  useEffect(() => {
    if (!reviewAttemptId) return;
    const controller = new AbortController();
    void loadReviewActions(paperId, reviewAttemptId, controller.signal)
      .then((data) => { if (!controller.signal.aborted) setReviewLoad({ key: reviewKey, data }); })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setReviewLoad({ key: reviewKey, error: err instanceof Error ? err.message : '无法读取自评与申诉。' });
      });
    return () => controller.abort();
  }, [paperId, reviewAttemptId, reviewKey, reviewReload]);

  const review = reviewLoad?.key === reviewKey ? reviewLoad.data : undefined;
  const reviewError = reviewLoad?.key === reviewKey ? reviewLoad.error : undefined;
  const updateReview = (update: (data: WorkbookReviewActions) => WorkbookReviewActions) => {
    setReviewLoad((prev) => (prev?.key === reviewKey && prev.data ? { key: reviewKey, data: update(prev.data) } : prev));
  };

  const flaggedItems = useMemo(() => new Set(sitting?.flaggedIds ?? []), [sitting?.flaggedIds]);
  const allQuestions = !submittedAttempt
    ? paper?.questions ?? []
    : submittedAttempt.questions ??
      (typeof submittedAttempt.paperRev === 'number' && submittedAttempt.paperRev === paper?.revision ? paper.questions : []);
  const questions = !submittedAttempt && sitting?.focusIds.length
    ? allQuestions.filter((q) => sitting.focusIds.includes(q.id))
    : allQuestions;
  const total = questions.length;
  const current = questions[index];
  const formalCriteria = submittedAttempt?.formalAssessment?.criteria;
  const readingGroup = useMemo(() => {
    const group = readingGroupOf(questions, current?.id, formalCriteria);
    if (!group || singleQuestionOnly) return null;
    const chars = group.material.paragraphs.reduce((sum, paragraph) => sum + paragraph.text.length, 0);
    return chars >= 240 || group.material.paragraphs.length >= 3 ? group : null;
  }, [questions, current?.id, singleQuestionOnly, formalCriteria]);

  const feedbackByQuestion = useMemo(() => {
    const map = new Map<string, NonNullable<WorkbookV2Attempt['feedback']>[number]>();
    for (const row of submittedAttempt?.feedback ?? []) map.set(row.questionId, row);
    return map;
  }, [submittedAttempt]);
  const assessmentByQuestion = useMemo(() => {
    const map = new Map<string, WorkbookV2Assessment>();
    for (const row of submittedAttempt?.assessments ?? []) map.set(row.questionId, row);
    return map;
  }, [submittedAttempt]);
  const correctedItemIds = useMemo(() => new Set(submittedAttempt?.correctedItemIds ?? []), [submittedAttempt]);
  const correctionItemIds = useMemo(() => new Set(submittedAttempt?.correctionItemIds ?? []), [submittedAttempt]);

  const answeringItems = useMemo(() => (current && !submittedAttempt ? [current.id] : []), [current, submittedAttempt]);
  const questionPresentation = useWorkbookPresentation(paperId, paper?.revision, answeringItems);
  const historicalItems = useMemo(() => (current && submittedAttempt ? [current.id] : []), [current, submittedAttempt]);
  const historicalPresentation = useWorkbookPresentation(
    paperId, submittedAttempt?.paperRev, historicalItems,
    submittedAttempt ? { kind: 'question', attempt: submittedAttempt } : undefined,
  );
  const currentFeedback = current ? feedbackByQuestion.get(current.id) : undefined;
  const solutionEligible =
    currentFeedback?.expected !== undefined && currentFeedback.expected !== null &&
    !(typeof currentFeedback.expected === 'object' && currentFeedback.expected.kind === 'rubric');
  const solutionItems = useMemo(
    () => (submittedAttempt && current && solutionEligible && historicalPresentation.allowed ? [current.id] : []),
    [submittedAttempt, current, solutionEligible, historicalPresentation.allowed],
  );
  const solutionPresentation = useWorkbookPresentation(
    paperId, submittedAttempt?.paperRev, solutionItems,
    submittedAttempt ? { kind: 'solution', attempt: submittedAttempt } : undefined,
  );

  const clearPendingDraft = useCallback(() => {
    if (draftTimerRef.current !== null) { window.clearTimeout(draftTimerRef.current); draftTimerRef.current = null; }
    pendingDraftRef.current = null;
  }, []);

  const commitDraft = useCallback((targetPaperId: string, next: WorkbookSitting) => {
    try {
      savedRaw.current = writeDraft(targetPaperId, savedRaw.current, next);
      setDraftError('');
      return true;
    } catch (failure) {
      setDraftError(failure instanceof Error ? failure.message : '暂时无法保存本机草稿。');
      return false;
    }
  }, []);

  const flushDraft = useCallback(() => {
    const pending = pendingDraftRef.current;
    clearPendingDraft();
    return pending ? commitDraft(pending.paperId, pending.draft) : true;
  }, [clearPendingDraft, commitDraft]);

  useEffect(() => {
    refreshAbortRef.current?.abort();
    clearPendingDraft();
    setIndex(0);
    setError('');
    setQueuedOffline(false);
    setLoadError('');
    setActionError('');
    setAssessingItem(null);
    setCorrectingItem(null);
    setOpenedHints({});
    setSavedTakeaways({});
    setSubmittedAttempt(null);
    setSitting(null);
    setCheckingDraft(true);
    setAttachmentWarning(false);
    setConfirmingDiscard(false);
    setDraftError('');
    setConfirmingSubmit(false);
    setFocusItemId(null);
    setBacktraceOpen(false);
    attachments.resetAll();
    setPaper(initialPaper && initialPaper.id === paperId ? initialPaper : null);

    if (initialPaper && initialPaper.id === paperId) return;
    const controller = new AbortController();
    loadPaper(paperId, controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted || activePaperIdRef.current !== paperId) return;
        if (loaded.id && loaded.id !== paperId) return;
        setPaper(loaded);
      })
      .catch((caught: unknown) => {
        if (!controller.signal.aborted && activePaperIdRef.current === paperId) {
          setLoadError(caught instanceof Error ? caught.message : '无法打开试卷。');
        }
      });
    return () => { controller.abort(); refreshAbortRef.current?.abort(); };
  }, [paperId, initialPaper, attachments.resetAll, loadVersion, clearPendingDraft]);

  useEffect(() => {
    if (!paper || !checkingDraft || !watermark.ready) return;
    const loaded = paper;
    let active = true;
    const raw = draftRaw(paperId);
    const stored = readDraft(raw, loaded);
    const params = new URLSearchParams(location.search);
    const requestedId = params.get('attempt');
    const requestedItem = params.get('item');
    const received = paper.attempts?.find((attempt) => attempt.requestId === stored?.requestId);
    const selected = paper.attempts?.find((attempt) => attempt.id === requestedId);
    if (requestedItem && !selected?.questions?.some((q) => q.id === requestedItem)) {
      setLoadError('这道原题当前无法打开。');
      return;
    }
    const unchanged = () => active && draftRaw(paperId) === raw;

    async function restore() {
      let recoverable = stored && !received ? stored : null;
      let expected = raw;
      try {
        if (recoverable?.frozen) {
          const id = recoverable.requestId;
          const isCurrent = () => unchanged() && sameGeneration(id);
          const body = await readFrozenSubmission(paperId, id, isCurrent);
          if (!active) return;
          if (!isCurrent()) throw new Error('草稿或删除状态已变化。');
          if (body && (body.requestId !== id || body.deletionWatermark !== deletionGeneration)) throw new Error('无法核对原交卷请求。');
          if (!body) {
            recoverable = { ...recoverable, frozen: false };
            expected = writeDraft(paperId, raw, recoverable);
          }
        } else if (raw && (!stored || received)) {
          retireDraft(paperId, raw, stored?.requestId);
          expected = draftRaw(paperId);
          if (!stored) setDraftError('原草稿已失效。请核对当前试卷后重新作答。');
        }
        savedRaw.current = expected;
      } catch (failure) {
        if (!active) return;
        setLoadError(failure instanceof Error ? failure.message : '无法恢复原草稿。');
        return;
      }
      if (recoverable) {
        setSitting(recoverable);
        setAttachmentWarning(recoverable.hadAttachments === true && !recoverable.frozen);
        const focused = recoverable.focusIds.length
          ? loaded.questions.filter((q) => recoverable.focusIds.includes(q.id))
          : loaded.questions;
        setIndex(Math.max(0, focused.findIndex((q) => q.id === recoverable.currentId)));
      }
      setSubmittedAttempt(selected ?? received ?? (!recoverable ? loaded.attempts?.[0] : undefined) ?? null);
      if (requestedItem) {
        const at = (selected?.questions ?? loaded.questions ?? []).findIndex((q) => q.id === requestedItem);
        setIndex(Math.max(0, at));
        setFocusItemId(requestedItem);
      }
      setCheckingDraft(false);
    }
    void restore();
    return () => { active = false; };
  }, [paper, paperId, checkingDraft, watermark.ready, deletionGeneration]);

  useEffect(() => {
    const onPageHide = () => { flushDraft(); };
    window.addEventListener('pagehide', onPageHide);
    return () => { window.removeEventListener('pagehide', onPageHide); flushDraft(); };
  }, [flushDraft, paperId]);

  useEffect(() => {
    if (!sitting || sameGeneration(sitting.requestId)) return;
    clearPendingDraft();
    if (savedRaw.current) retireDraft(paperId, savedRaw.current, sitting.requestId);
    savedRaw.current = draftRaw(paperId);
    setSitting(null);
    setAttachmentWarning(false);
    setConfirmingDiscard(false);
    setIndex(0);
    setConfirmingSubmit(false);
    attachments.resetAll();
    setDraftError('隐私记录已更新，原草稿已清除。');
  }, [deletionGeneration, paperId, sitting, attachments.resetAll, clearPendingDraft]);

  useEffect(() => {
    function changed(event: StorageEvent) {
      if (event.key === draftStorageKey(paperId) && event.newValue !== savedRaw.current) {
        clearPendingDraft();
        setDraftError('另一窗口已更新草稿。请重新打开试卷继续。');
      }
    }
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [paperId, clearPendingDraft]);

  const saveSitting = useCallback((next: WorkbookSitting, immediate = false) => {
    if (immediate) {
      clearPendingDraft();
      if (!commitDraft(paperId, next)) return false;
      setSitting(next);
      return true;
    }
    setSitting(next);
    pendingDraftRef.current = { paperId, draft: next };
    if (draftTimerRef.current !== null) window.clearTimeout(draftTimerRef.current);
    draftTimerRef.current = window.setTimeout(() => { flushDraft(); }, 250);
    return true;
  }, [paperId, clearPendingDraft, commitDraft, flushDraft]);

  const newSitting = useCallback((focusIds: string[] = []): WorkbookSitting | null => {
    if (!watermark.ready || !paper) return null;
    try {
      return { requestId: submissionId(), revision: paper.revision ?? null, items: {}, focusIds, flaggedIds: [], currentId: null, frozen: false, consentedIds: [] };
    } catch {
      setDraftError('暂时无法在此浏览器建立新草稿。');
      return null;
    }
  }, [paper, watermark.ready]);

  const hasAttachments = Object.values(attachments.itemsByQuestion).some((entries) => entries.length > 0);
  useEffect(() => {
    if (checkingDraft || submittedAttempt || sitting?.frozen || submitLock.current || attachmentWarning) return;
    if (hasAttachments === Boolean(sitting?.hadAttachments)) return;
    const currentSitting = sitting ?? newSitting();
    if (currentSitting) saveSitting({ ...currentSitting, hadAttachments: hasAttachments });
  }, [checkingDraft, hasAttachments, sitting, submittedAttempt, attachmentWarning, newSitting, saveSitting]);

  const patchItem = useCallback((itemId: string, patch: Partial<ItemState>) => {
    const currentSitting = sitting ?? newSitting();
    if (!currentSitting || currentSitting.frozen || submitLock.current) return;
    const previous = currentSitting.items[itemId] ?? emptyItem();
    const imported = !paper?.attempts?.length && previous.scratch === undefined ? priorScratch(paperId, itemId) : '';
    saveSitting({
      ...currentSitting,
      currentId: itemId,
      items: { ...currentSitting.items, [itemId]: { ...previous, ...(imported && { scratch: imported }), ...patch } },
    });
  }, [sitting, newSitting, saveSitting, paper, paperId]);

  const handleOpenedHintChange = useCallback((itemId: string, next: OpenedHintState) => {
    setOpenedHints((prev) => ({ ...prev, [itemId]: next }));
  }, []);
  const handleSavedTakeawayChange = useCallback((itemId: string, next: SavedTakeawayState | null) => {
    setSavedTakeaways((prev) => ({ ...prev, [itemId]: next }));
  }, []);

  const answered = useMemo(
    () =>
      new Set(
        questions
          .filter((q) => (items[q.id]?.answer ?? '').trim() !== '' || (attachments.summariesByQuestion[q.id]?.done ?? 0) > 0)
          .map((q) => q.id),
      ),
    [questions, items, attachments.summariesByQuestion],
  );

  const toggleFlag = (itemId: string) => {
    const currentSitting = sitting ?? newSitting();
    if (!currentSitting || currentSitting.frozen || submitLock.current) return;
    const flaggedIds = currentSitting.flaggedIds.includes(itemId)
      ? currentSitting.flaggedIds.filter((id) => id !== itemId)
      : [...currentSitting.flaggedIds, itemId];
    saveSitting({ ...currentSitting, flaggedIds, currentId: itemId });
  };

  const modelGradingItems = questions.filter(q => answered.has(q.id) && q.kind === 'bank' && q.requiresAssessmentConsent);
  const gradingExceptions = Array.isArray(sitting?.assessmentExcludedIds) ? sitting.assessmentExcludedIds : [];
  const modelGradingIds = modelGradingItems.filter(q => !gradingExceptions.includes(q.id)).map(q => q.id);

  const includeInModelGrading = (itemId: string, included: boolean) => {
    const currentSitting = sitting ?? newSitting();
    if (!currentSitting || currentSitting.frozen || submitLock.current) return;
    const ids = new Set(gradingExceptions);
    if (included) ids.delete(itemId); else ids.add(itemId);
    saveSitting({ ...currentSitting, assessmentExcludedIds: [...ids] });
  };

  const go = useCallback((next: number, focus = false) => {
    const target = questions[next];
    if (!target) return;
    setIndex(next);
    setFocusItemId(focus ? target.id : null);
    if (!submittedAttempt && sitting && !sitting.frozen && !submitLock.current) {
      saveSitting({ ...sitting, currentId: target.id });
    }
  }, [questions, submittedAttempt, sitting, saveSitting]);

  useEffect(() => {
    navRef.current?.querySelector<HTMLElement>('[aria-current="step"]')?.scrollIntoView({
      behavior: 'smooth',
      inline: 'center',
      block: 'nearest',
    });
  }, [index]);

  useEffect(() => {
    if (total <= 1) return;
    function onKeyDown(event: KeyboardEvent) {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented || isImeComposing(event)) return;
      const t = event.target instanceof HTMLElement ? event.target : null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if (event.key === 'ArrowLeft' && index > 0) { event.preventDefault(); go(index - 1, true); }
      else if (event.key === 'ArrowRight' && index < total - 1) { event.preventDefault(); go(index + 1, true); }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [go, index, total]);

  const submit = useCallback(async (gradeWithModel = false) => {
    if (!paper || paper.id !== paperId || !watermark.ready || attachments.lock.locked || submitLock.current || submittedAttempt || attachmentWarning) return;
    if (!sitting?.frozen && !answered.size) return;
    if (!flushDraft()) return;
    const active: WorkbookSitting | null = readDraft(savedRaw.current, paper);
    if (!active || active.requestId !== sitting?.requestId || draftRaw(paperId) !== savedRaw.current || !sameGeneration(active.requestId)) return;
    if (!active.frozen) {
      const incomplete = questions.findIndex(question => question.kind === 'bank' &&
        parseStructuredBankAnswerRows(active.items[question.id]?.answer ?? '')?.some(({ value }) =>
          value.kind === 'numeric' && typeof value.value === 'string' &&
          /(?:[eE]|\^)\s*\{?\s*[+\-−]?\s*$/.test(value.value.normalize('NFKC'))));
      if (incomplete >= 0) {
        setIndex(incomplete);
        setError(`第 ${incomplete + 1} 题的数值指数尚未写完，请补全后交卷。`);
        return;
      }
    }
    const consentedIds = gradeWithModel ? modelGradingIds : [];
    if (!active.frozen && !saveSitting({ ...active, consentedIds, frozen: true }, true)) return;
    const frozenRaw = savedRaw.current;
    const isCurrentSitting = () => activePaperIdRef.current === paperId && draftRaw(paperId) === frozenRaw && sameGeneration(active.requestId);
    submitLock.current = true;
    setBusy(true);
    setError('');
    setQueuedOffline(false);
    let immutablePayload: Awaited<ReturnType<typeof freezeSubmission>> | undefined;
    try {
      const answers: Record<string, string | null> = {};
      const confidence: Record<string, number> = {};
      const questionAttachments: QuestionAttachmentsPayload = {};
      for (const question of questions) {
        const item = active.items[question.id];
        const raw = item?.answer ?? '';
        const keepLeadingIndent = question.kind === 'bank' || question.kind === 'rubric';
        answers[question.id] = raw.trim()
          ? (keepLeadingIndent ? raw.replace(/\s+$/, '') : raw.trim())
          : null;
        if (item?.confidence) confidence[question.id] = item.confidence;
        const done = (attachments.itemsByQuestion[question.id] ?? [])
          .filter((entry) => entry.state.phase === 'done')
          .map((entry) => (entry.state.phase === 'done' ? { originalId: entry.state.originalId, rev: entry.state.rev } : null))
          .filter((entry): entry is { originalId: string; rev: number } => entry !== null);
        if (done.length) questionAttachments[question.id] = done;
      }
      const requiresConsent = questions.filter(q => q.kind === 'bank' && q.requiresAssessmentConsent === true).map(q => q.id);
      const consented = new Set(consentedIds);
      const snapshot = checkSnapshot.current;
      const preSubmitRevisions = snapshot && paper.revision !== undefined
        ? questions.flatMap((question) => {
          const original = snapshot.get(question.id);
          const current = active.items[question.id]?.answer ?? '';
          return original !== undefined && original.trim() !== current.trim()
            ? [{ draftRequestId: active.requestId, paperRev: paper.revision as number, itemId: question.id, originalAnswer: original || null }]
            : [];
        })
        : [];
      const isSealed = paper.sealedPractice === true;
      const assessmentConsent = assessmentConsentFor(requiresConsent, consented);
      const body = {
        requestId: active.requestId,
        answers,
        ...(Object.keys(confidence).length ? { confidence } : {}),
        ...(Object.keys(questionAttachments).length ? { questionAttachments } : {}),
        ...(!isSealed && paper.revision !== undefined ? { paperRev: paper.revision } : {}),
        ...(preSubmitRevisions.length ? { preSubmitRevisions } : {}),
        ...(assessmentConsent ? { assessmentConsent } : {}),
      };
      const immutable = active.frozen
        ? await readFrozenSubmission(paperId, active.requestId, isCurrentSitting)
        : await freezeSubmission(paperId, active.requestId, isCurrentSitting, () => ({
            ...body,
            deletionWatermark: bindDeletionWatermark(active.requestId),
          }));
      immutablePayload = immutable;
      if (!immutable || !isCurrentSitting()) throw new Error('无法核对原交卷请求，请重新打开试卷。');
      const next = await submitAttempt(paperId, immutable);
      const received = next?.attempts?.find((attempt) => attempt.requestId === active.requestId);
      if (!received || next.id !== paperId || (immutable.paperRev !== undefined && received.paperRev !== immutable.paperRev)) {
        throw new Error('尚未收到本次交卷回执，可重试原提交。');
      }
      const current = isCurrentSitting();
      if (frozenRaw) retireDraft(paperId, frozenRaw, active.requestId);
      if (!current) return;
      savedRaw.current = draftRaw(paperId);
      justSubmitted.current = true;
      setSitting(null);
      setSubmittedAttempt(received);
      setPaper(next);
      setIndex(0);
      setConfirmingSubmit(false);
      attachments.resetAll();
    } catch (caught: unknown) {
      if (!isCurrentSitting()) return;
      if (isNotFound(caught)) {
        setError('当前试卷无法接收作答，请重新打开试卷。');
      } else if (deletedSubmission(caught)) {
        if (frozenRaw) retireDraft(paperId, frozenRaw, active.requestId);
        savedRaw.current = draftRaw(paperId);
        setSitting(null);
        attachments.resetAll();
        setError('隐私记录已更新，原草稿已清除。');
      } else if (caught instanceof ApiError && caught.status === 400 && frozenRaw) {
        const next = { ...active, frozen: false, requestId: submissionId() };
        if (saveSitting(next, true)) {
          retireDraft(paperId, frozenRaw, active.requestId);
          setError(caught.message);
        }
      } else if ((!navigator.onLine || !(caught instanceof ApiError)) && immutablePayload) {
        try {
          await enqueue({ kind: 'paper', id: active.requestId, paperId, submission: immutablePayload });
          if (isCurrentSitting()) setQueuedOffline(true);
        } catch {
          if (!isCurrentSitting()) return;
          setError(caught instanceof Error ? caught.message : '交卷失败，请重试。');
        }
      } else {
        setError(caught instanceof Error ? caught.message : '交卷失败，请重试。');
      }
    } finally {
      submitLock.current = false;
      setBusy(false);
    }
  }, [paper, watermark.ready, attachments, submittedAttempt, attachmentWarning, sitting, saveSitting, flushDraft, questions, paperId, answered.size, modelGradingIds]);

  const pendingCheck = useRef<AbortController | null>(null);
  useEffect(() => {
    setConfirmingSubmit(false);
    setPreSubmit([]);
    setPreSubmitLoading(false);
    checkSnapshot.current = null;
    return () => { pendingCheck.current?.abort(); };
  }, [paperId, sitting?.requestId, submittedAttempt?.id]);

  function closeSubmitCard() {
    pendingCheck.current?.abort();
    pendingCheck.current = null;
    setPreSubmitLoading(false);
    setConfirmingSubmit(false);
  }

  function beginSubmit() {
    if (sitting?.frozen) { void submit(); return; }
    if (!sitting || !answered.size || busy || confirmingSubmit) return;
    const controller = new AbortController();
    pendingCheck.current = controller;
    setConfirmingSubmit(true);
    setPreSubmit([]);
    setPreSubmitLoading(true);
    setPreSubmitUnavailable(false);
    setError('');
    setActionError('');
    const initialAnswers = new Map(questions.map(question => [question.id, items[question.id]?.answer ?? '']));
    const finish = (pitfalls: readonly PreSubmitPitfall[], failed = false) => {
      if (controller.signal.aborted || paperId !== activePaperIdRef.current) return;
      pendingCheck.current = null;
      if (pitfalls.length) checkSnapshot.current ??= initialAnswers;
      setPreSubmit(pitfalls);
      setPreSubmitLoading(false);
      if (failed) setPreSubmitUnavailable(true);
    };
    void loadPreSubmitPitfalls(paperId, controller.signal).then(pitfalls => finish(pitfalls),
      failure => finish([], !(failure instanceof ApiError && failure.status === 404)));
  }

  function startRedo(focusIds: string[]) {
    const next = newSitting(focusIds);
    if (!next || !saveSitting(next, true)) return;
    setIndex(0);
    setError('');
    setQueuedOffline(false);
    setActionError('');
    setAttachmentWarning(false);
    setSubmittedAttempt(null);
    setOpenedHints({});
    setSavedTakeaways({});
    attachments.resetAll();
    const url = new URL(location.href);
    url.searchParams.delete('attempt');
    url.searchParams.delete('item');
    history.replaceState(history.state, '', url);
    reviewHeading.current?.scrollIntoView({ block: 'start' });
  }

  function selectAttempt(attempt: WorkbookV2Attempt) {
    setIndex(0);
    setActionError('');
    setConfirmingDiscard(false);
    setSubmittedAttempt(attempt);
    const url = new URL(location.href);
    url.searchParams.set('attempt', attempt.id);
    url.searchParams.delete('item');
    history.replaceState(history.state, '', url);
    reviewHeading.current?.focus();
  }

  function discardSitting() {
    if (!sitting || sitting.frozen) return;
    flushDraft();
    if (!savedRaw.current) return;
    if (draftRaw(paperId) !== savedRaw.current) {
      setDraftError('另一窗口已更新草稿。请重新打开试卷继续。');
      return;
    }
    retireDraft(paperId, savedRaw.current, sitting.requestId);
    savedRaw.current = draftRaw(paperId);
    setSitting(null);
    setAttachmentWarning(false);
    setConfirmingDiscard(false);
    setOpenedHints({});
    setError('');
    setQueuedOffline(false);
    attachments.resetAll();
    const latest = paper?.attempts?.[0];
    if (latest) selectAttempt(latest);
    else setIndex(0);
  }

  const jumpToQuestion = useCallback((itemId: string) => {
    const nextIndex = questions.findIndex((q) => q.id === itemId);
    if (nextIndex < 0) return;
    go(nextIndex);
    setFocusItemId(itemId);
    // A spent material focus must never re-open the passage drawer on the question just opened.
    setMaterialFocus(null);
  }, [questions, go]);

  const refreshPaper = useCallback(async () => {
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    const requestedPaperId = paperId;
    const next = await loadPaper(requestedPaperId, controller.signal);
    if (controller.signal.aborted || activePaperIdRef.current !== requestedPaperId) return;
    setPaper(next);
    setSubmittedAttempt((prev) =>
      !prev ? next.attempts?.[0] ?? null : next.attempts?.find((a) => a.id === prev.id) ?? next.attempts?.[0] ?? null,
    );
  }, [paperId]);

  const handleAssess = useCallback(async (itemId: string) => {
    if (!submittedAttempt || assessingItem || !assessmentSettings) return;
    setActionError('');
    setAssessingItem(itemId);
    try {
      const route = selectedRoute(assessmentSettings);
      const next = await assessRubric(paperId, submittedAttempt.id, {
        requestId: requestId(),
        questionId: itemId,
        consent: 'send-question-answer-rubric',
        providerBaseUrl: assessmentSettings.baseUrl,
        ...(route ? { route } : {}),
      });
      setPaper(next);
      setSubmittedAttempt((prev) => next.attempts?.find((a) => a.id === prev?.id) ?? next.attempts?.[0] ?? null);
    } catch (caught: unknown) {
      setActionError(caught instanceof ApiError ? caught.message : caught instanceof Error ? caught.message : '批改没有完成。');
    } finally {
      setAssessingItem(null);
    }
  }, [submittedAttempt, assessingItem, assessmentSettings, paperId]);

  const handleCorrect = useCallback(async (itemId: string, attemptRev: number) => {
    if (!submittedAttempt || correctingItem) return;
    setActionError('');
    setCorrectingItem(itemId);
    try {
      await markCorrected(paperId, submittedAttempt.id, { requestId: requestId(), attemptRev, itemId });
      await refreshPaper();
    } catch (caught: unknown) {
      setActionError(deletedSubmission(caught) ? '隐私记录已更新，请重新打开原作答。' : '未能记录订正，请重试。');
    } finally {
      setCorrectingItem(null);
    }
  }, [submittedAttempt, correctingItem, paperId, refreshPaper]);

  useEffect(() => {
    if (!confirmingSubmit) return;
    submitConfirmation.current?.focus();
    submitConfirmation.current?.scrollIntoView({ block: 'center' });
  }, [confirmingSubmit]);

  useEffect(() => {
    if (!submittedAttempt || !justSubmitted.current) return;
    justSubmitted.current = false;
    reviewHeading.current?.focus();
    reviewHeading.current?.scrollIntoView({ block: 'start' });
  }, [submittedAttempt]);

  useEffect(() => {
    if (!focusItemId) return;
    const element = document.querySelector<HTMLElement>(`[data-wbv2-question-id="${CSS.escape(focusItemId)}"]`);
    if (!element) return;
    element.scrollIntoView({ block: 'start' });
    element.focus({ preventScroll: true });
    setFocusItemId(null);
  }, [focusItemId, questionPresentation.allowed, historicalPresentation.allowed]);

  useEffect(() => { setBacktraceOpen(false); }, [paperId, current?.id]);

  const currentMaterialAnchors = useMemo(() => {
    if (!current || !submittedAttempt?.formalAssessment?.criteria) return undefined;
    const anchors = submittedAttempt.formalAssessment.criteria
      .filter(criterion => criterion.itemId === current.id)
      .flatMap(criterion => [...(criterion.materialAnchors ?? [])]);
    return anchors.length ? anchors : undefined;
  }, [current, submittedAttempt?.formalAssessment]);
  const jumpToMaterial = useCallback((anchor: WorkbookMaterialAnchor) => {
    setMaterialFocus(previous => ({
      ...anchor,
      paragraphId: readingGroup?.anchorIds.get(anchor) ?? anchor.paragraphId,
      nonce: (previous?.nonce ?? 0) + 1,
    }));
  }, [readingGroup]);

  const retryIds = useMemo(() => {
    if (!submittedAttempt || !paper) return [];
    return paper.questions.filter((q) => {
      const appeal = review && Object.hasOwn(review.appeals, q.id) ? review.appeals[q.id] : undefined;
      const verdict = appeal?.status === 'resolved' && !appeal.stale
        ? appeal.resolution.verdict
        : assessmentByQuestion.get(q.id)?.verdict ?? feedbackByQuestion.get(q.id)?.result;
      return verdict === 'incorrect' || verdict === 'partial';
    }).map((q) => q.id);
  }, [submittedAttempt, paper, review, assessmentByQuestion, feedbackByQuestion]);

  if (loadError) {
    return (
      <div className="wbv2">
        <EmptyState
          title={singleQuestionOnly ? '题目暂时打不开' : '暂时无法打开试卷'}
          description={loadError}
          action={<Button variant="tonal" onClick={() => setLoadVersion((v) => v + 1)}>{singleQuestionOnly ? '重试' : '重新打开'}</Button>}
        />
      </div>
    );
  }
  if (!paper) return <div className="wbv2"><LoadingIndicator label="正在打开试卷…" /></div>;
  if (checkingDraft) return <div className="wbv2">{watermark.notice ?? <LoadingIndicator label="正在恢复答题进度…" />}</div>;

  const currentItem = current ? (items[current.id] ?? emptyItem()) : emptyItem();
  const answeringCard = current ? (
    <FocusedQuestionCard
      key={`${paperId}:${current.id}`}
      paperId={paperId}
      paperRev={paper.revision}
      index={index}
      total={total}
      question={current}
      answer={currentItem.answer}
      onAnswer={(itemId, nextAnswer) => patchItem(itemId, { answer: nextAnswer })}
      attachmentController={attachments}
      l0Source={(l0Sources ?? paper.l0Sources)?.[current.id]}
      hintLadder={paper.hintLadders?.[current.id]}
      masterFirst30s={paper.masterFirst30s?.[current.id]}
      openedHint={openedHints[current.id]}
      onOpenedHintChange={handleOpenedHintChange}
      scratch={currentItem.scratch ?? (!paper.attempts?.length ? priorScratch(paperId, current.id) : '')}
      onScratchChange={(value) => patchItem(current.id, { scratch: value })}
      disabled={busy || !watermark.ready || sitting?.frozen === true}
      submitted={false}
      onCite={onCiteToCompanion}
      hideSharedMaterial={readingGroup !== null}
      assessmentConsent={sitting?.frozen ? sitting.consentedIds?.includes(current.id) === true : !gradingExceptions.includes(current.id)}
      onAssessmentConsent={(value) => includeInModelGrading(current.id, value)}
    />
  ) : null;

  const reviewAttachments = current && submittedAttempt ? submittedAttempt.questionAttachments?.[current.id] : undefined;
  const rawSubmittedAnswer = current && submittedAttempt?.answers ? submittedAttempt.answers[current.id] : undefined;
  const currentSubmittedAnswer =
    typeof rawSubmittedAnswer === 'string' || typeof rawSubmittedAnswer === 'number' || rawSubmittedAnswer === null
      ? rawSubmittedAnswer : undefined;
  const otherBlockedIndex =
    current && attachments.lock.locked
      ? questions.findIndex((q) => q.id !== current.id && attachments.lock.blockedItemIds.includes(q.id))
      : -1;
  const reviewFeedback = currentFeedback && solutionEligible && !solutionPresentation.allowed
    ? { ...currentFeedback, expected: null, explanation: null }
    : currentFeedback;
  const currentAssessment = current ? assessmentByQuestion.get(current.id) : undefined;
  const currentAppeal = current && review && Object.hasOwn(review.appeals, current.id) ? review.appeals[current.id] : undefined;
  const currentSelf = current && review && Object.hasOwn(review.selfEvaluations, current.id) ? review.selfEvaluations[current.id] : undefined;
  const currentReviewVerdict = currentAppeal?.status === 'resolved' && !currentAppeal.stale
    ? currentAppeal.resolution.verdict
    : currentAssessment?.verdict ?? currentFeedback?.result;
  const currentCorrected = current ? correctedItemIds.has(current.id) : false;
  const currentAssessEligible =
    submittedAttempt !== null && current?.kind === 'rubric' &&
    currentFeedback?.answer !== null && currentFeedback?.answer !== undefined &&
    (currentAssessment === undefined || currentAssessment.verdict === 'pending') && Boolean(assessmentSettings);
  const currentCorrection =
    submittedAttempt !== null && current !== undefined && currentFeedback !== undefined &&
    (currentCorrected || currentReviewVerdict === 'incorrect' || currentReviewVerdict === 'partial') &&
    currentFeedback.answer !== null && currentFeedback.answer !== undefined &&
    correctionItemIds.has(current.id) && typeof submittedAttempt.rev === 'number'
      ? { attemptRev: submittedAttempt.rev, recorded: currentCorrected }
      : undefined;
  const currentMistake = submittedAttempt !== null && current !== undefined &&
    (currentReviewVerdict === 'incorrect' || currentReviewVerdict === 'partial');
  const currentDualBacktrace = current
    ? (currentFeedback?.dualBacktrace ?? submittedAttempt?.dualBacktraceByQuestion?.[current.id] ?? dualBacktraceByQuestion?.[current.id])
    : undefined;
  const currentBacktraceHits = currentDualBacktrace
    ? currentDualBacktrace.similarMistakes.length + currentDualBacktrace.independentSuccesses.length
    : 0;
  const submissionBlocked = !watermark.ready || attachments.lock.locked || busy || attachmentWarning || (!sitting?.frozen && !answered.size);
  const viewedAttempt = submittedAttempt?.id ?? '';

  const score = submittedAttempt?.formalAssessment?.score;
  const auditScore = score && formalCriteria?.some(criterion => criterion.grader_audit)
    ? formalCriteria.reduce((total, criterion) => total + (criterion.grader_audit?.earned ?? criterion.earned ?? 0), 0)
    : undefined;
  const scoreLabel = score
    ? `${auditScore === undefined ? '' : '概念 '}${score.earned} / ${score.maximum} 分`
    : submittedAttempt?.total && typeof submittedAttempt.correctCount === 'number'
      ? `答对 ${submittedAttempt.correctCount} / ${submittedAttempt.total}`
      : '已交卷';

  const verdictTone = (result: string | undefined): 'correct' | 'partial' | 'incorrect' | 'pending' | undefined =>
    result === 'correct' || result === 'partial' || result === 'incorrect' || result === 'pending' ? result : undefined;
  const renderReviewCard = (q: FocusedQuestion, a: WorkbookV2Attempt) => (
            <FocusedQuestionCard
              key={`${reviewKey}:${q.id}`}
              paperId={paperId}
              paperRev={a.paperRev ?? paper.revision}
              index={index}
              total={total}
              question={q}
              answer=""
              onAnswer={() => {}}
              attachmentController={attachments}
              reviewAttachments={reviewAttachments}
              feedback={reviewFeedback}
              hintLadder={paper.hintLadders?.[q.id]}
              masterFirst30s={paper.masterFirst30s?.[q.id]}
              submittedAnswer={currentSubmittedAnswer}
              savedTakeaway={savedTakeaways[q.id]}
              onSavedTakeawayChange={handleSavedTakeawayChange}
              attemptId={a.id}
              attemptRev={a.rev}
              assessment={currentAssessment}
              assessEligible={currentAssessEligible}
              assessing={assessingItem === q.id}
              onAssess={currentAssessEligible ? () => void handleAssess(q.id) : undefined}
              assessmentDestination={assessmentSettings && { model: assessmentSettings.model, baseUrl: assessmentSettings.baseUrl }}
              correction={currentCorrection}
              reviewActions={review ? {
                paperId, attemptId: a.id, itemId: q.id, self: currentSelf, appeal: currentAppeal,
                suggestPartial: currentReviewVerdict === 'partial',
                onSelf: (value) => updateReview((data) => ({ ...data, selfEvaluations: { ...data.selfEvaluations, [q.id]: value } })),
                onAppeal: (value) => {
                  updateReview((data) => ({ ...data, appeals: { ...data.appeals, [q.id]: value } }));
                  if (value.status === 'resolved') void refreshPaper().catch(() => setActionError('复核结论已保存，卷面刷新失败。'));
                },
              } : undefined}
              correctionBusy={correctingItem === q.id}
              onCorrect={currentCorrection ? () => void handleCorrect(q.id, currentCorrection.attemptRev) : undefined}
              submitted
              disabled
              onCite={onCiteToCompanion}
      hideSharedMaterial={readingGroup !== null}
      criteria={formalCriteria?.filter(criterion => criterion.itemId === q.id)}
      materialAnchors={currentMaterialAnchors}
      onJumpToMaterial={jumpToMaterial}
      materialFocus={readingGroup ? null : materialFocus}
    />
  );

  return (
    <div className="wbv2">
      {!submittedAttempt ? (
        !singleQuestionOnly && (
          <header className="wbv2-paper-head">
            <div className="wbv2-head-copy">
              <h1 className="wbv2-paper-title" ref={reviewHeading} tabIndex={-1}>{paper.title || '试卷'}</h1>
              <p className="wbv2-progress tnum">
                {sitting?.focusIds.length ? '错题重做 · ' : ''}已答 {answered.size} / {total} 题
              </p>
            </div>
            <div className="wbv2-head-actions">
              {paper.attempts?.[0] && (
                <Button variant="text" size="sm" disabled={busy || confirmingSubmit}
                  onClick={() => { if (paper.attempts?.[0]) selectAttempt(paper.attempts[0]); }}>
                  上次作答
                </Button>
              )}
              {printHref && <Button variant="text" size="sm" href={printHref}>打印</Button>}
              {printHref && <PdfExportButton key={paperId} paperId={paperId}/>}
            </div>
          </header>
        )
      ) : (
        <section className="wbv2-review-digest" aria-label="本次作答">
          <div className="wbv2-digest-row">
            <div className="wbv2-digest-title">
              <h1 className="wbv2-paper-title" ref={reviewHeading} tabIndex={-1}>{paper.title || '试卷'}</h1>
              <Chip tone="sage" className="tnum">{scoreLabel}</Chip>
              {auditScore !== undefined && score && <Chip className="tnum">阅卷 {auditScore} / {score.maximum} 分</Chip>}
            </div>
            <div className="wbv2-digest-actions">
              {sitting ? (
                <>
                  <Button variant="filled" size="sm" onClick={() => {
                    setConfirmingDiscard(false);
                    setSubmittedAttempt(null);
                    const next = (sitting.focusIds.length ? paper.questions.filter((q) => sitting.focusIds.includes(q.id)) : paper.questions)
                      .findIndex((q) => q.id === sitting.currentId);
                    setIndex(Math.max(0, next));
                    const url = new URL(location.href);
                    url.searchParams.delete('attempt');
                    history.replaceState(history.state, '', url);
                  }}>继续草稿</Button>
                  {!sitting.frozen && <Button variant="text" size="sm" onClick={() => setConfirmingDiscard(true)}>放弃草稿</Button>}
                </>
              ) : (
                <>
                  {retryIds.length > 0 && (
                    <Button variant="filled" size="sm" disabled={!watermark.ready || Boolean(assessingItem || correctingItem)}
                      onClick={() => startRedo(retryIds)}>
                      重做错题（{retryIds.length}）
                    </Button>
                  )}
                  <Button variant="tonal" size="sm" disabled={!watermark.ready || Boolean(assessingItem || correctingItem)}
                    onClick={() => startRedo([])}>
                    整卷重做
                  </Button>
                </>
              )}
              {printHref && <Button variant="text" size="sm" href={printHref}>打印</Button>}
            </div>
          </div>
          {((paper.attempts?.length ?? 0) > 1 || submittedAttempt.formalAssessment?.state === 'queued' || submittedAttempt.formalAssessment?.reason) && (
            <div className="wbv2-digest-meta">
              {(paper.attempts?.length ?? 0) > 1 && (
                <select aria-label="作答历史" className="wbv2-history-select" value={viewedAttempt}
                  disabled={Boolean(assessingItem || correctingItem)}
                  onChange={(event) => {
                    const next = paper.attempts?.find((a) => a.id === event.target.value);
                    if (next) selectAttempt(next);
                  }}>
                  {paper.attempts?.map((attempt, pos, list) => (
                    <option key={attempt.id} value={attempt.id}>
                      第 {list.length - pos} 次 · {new Date(attempt.submittedAt).toLocaleString('zh-CN')}
                    </option>
                  ))}
                </select>
              )}
              {submittedAttempt.formalAssessment?.state === 'queued' && (
                <Button variant="text" size="sm" onClick={() => void refreshPaper().catch(() => setActionError('暂时无法刷新批改进度。'))}>
                  刷新批改进度
                </Button>
              )}
              {submittedAttempt.formalAssessment?.reason && (
                <span className="wbv2-confirm-text" role="status">{submittedAttempt.formalAssessment.reason}</span>
              )}
            </div>
          )}
          <ExamTimeValueBar value={submittedAttempt.examTimeValue} focusedItemId={current?.id} onJump={jumpToQuestion} />
        </section>
      )}

      {draftError && (
        <Banner tone="danger" action={<Button variant="text" size="sm" onClick={() => setLoadVersion((v) => v + 1)}>{singleQuestionOnly ? '重试' : '重新打开'}</Button>}>
          {draftError}
        </Banner>
      )}
      {confirmingDiscard && (
        <Banner
          tone="amber"
          action={
            <>
              <Button variant="danger" size="sm" onClick={discardSitting}>确认放弃</Button>
              <Button variant="text" size="sm" onClick={() => setConfirmingDiscard(false)}>保留草稿</Button>
            </>
          }
        >
          放弃后，本次未交卷的内容将被清除。
        </Banner>
      )}
      {attachmentWarning && !submittedAttempt && (
        <Banner tone="info" action={<Button variant="text" size="sm" onClick={() => setAttachmentWarning(false)}>已核对</Button>}>
          这次作答曾添加手写图，刷新后需要重新选择图片。
        </Banner>
      )}
      {total === 0 && submittedAttempt && <p className="wbv2-confirm-text" role="status">这次作答的原卷题面暂时无法打开。</p>}

      {!singleQuestionOnly && total > 1 && (
        <div className="wbv2-topbar">
          <button type="button" className="wbv2-arrow" aria-label="上一题" disabled={index === 0} onClick={() => go(index - 1)}>‹</button>
          <div className="wbv2-nav" role="group" aria-label="题目切换" ref={navRef}>
            {questions.map((question, order) => {
              const summary = attachments.summariesByQuestion[question.id];
              const qFeedback = feedbackByQuestion.get(question.id);
              const qAssessment = assessmentByQuestion.get(question.id);
              const isCorrected = correctedItemIds.has(question.id);
              const navVerdict = qAssessment?.verdict ?? qFeedback?.result;
              const flagged = !submittedAttempt && flaggedItems.has(question.id);
              const isAnswered = !submittedAttempt && answered.has(question.id);
              const classes = [
                'wbv2-num',
                isAnswered ? 'is-answered' : '',
                flagged ? 'is-flagged' : '',
                summary?.failed ? 'is-upload-error' : summary?.uploading ? 'is-uploading' : '',
                isCorrected || navVerdict === 'correct' ? 'is-correct'
                  : navVerdict === 'incorrect' ? 'is-incorrect'
                  : navVerdict === 'partial' ? 'is-partial' : '',
              ].filter(Boolean).join(' ');
              return (
                <button
                  key={question.id}
                  type="button"
                  aria-current={order === index ? 'step' : undefined}
                  className={classes}
                  onClick={() => go(order)}
                  aria-label={[
                    `第 ${order + 1} 题`,
                    flagged ? '存疑' : '',
                    navVerdict === 'correct' ? '正确' : navVerdict === 'incorrect' ? '待订正'
                      : navVerdict === 'partial' ? '部分正确' : navVerdict === 'pending' ? '待批改'
                      : navVerdict === 'unanswered' ? '未作答' : isAnswered ? '已作答' : '',
                  ].filter(Boolean).join('，')}
                >
                  {order + 1}
                </button>
              );
            })}
          </div>
          <button type="button" className="wbv2-arrow" aria-label="下一题" disabled={index >= total - 1} onClick={() => go(index + 1)}>›</button>
        </div>
      )}

      {current && !submittedAttempt && (
        <>
          {!questionPresentation.allowed && (
            <Banner
              tone={questionPresentation.error ? 'danger' : 'info'}
              action={questionPresentation.error ? <Button variant="text" size="sm" onClick={questionPresentation.retry}>重试</Button> : undefined}
            >
              {questionPresentation.error ?? '正在准备题面…'}
            </Banner>
          )}
          <QuestionPresentation value={questionPresentation.questionPermit}>
            {questionPresentation.allowed && (
              <ErrorBoundary scope="card" resetKey={`${paperId}:${current.id}`} title="这道题暂时无法显示">
                {readingGroup ? (
                  <ReadingWorkspace
                    key={`reading:${paperId}:${readingGroup.key}`}
                    group={readingGroup}
                    currentId={current.id}
                    submitted={false}
                    verdictOf={() => undefined}
                    answered={answered}
                    onJump={jumpToQuestion}
                    focus={null}
                  >
                    {answeringCard}
                  </ReadingWorkspace>
                ) : (
                  answeringCard
                )}
              </ErrorBoundary>
            )}
          </QuestionPresentation>
        </>
      )}

      {current && submittedAttempt && (
        <>
          {!historicalPresentation.allowed && (
            <Banner
              tone={historicalPresentation.error ? 'danger' : 'info'}
              action={historicalPresentation.error ? <Button variant="text" size="sm" onClick={historicalPresentation.retry}>重试</Button> : undefined}
            >
              {historicalPresentation.error ?? '正在加载历史题面…'}
            </Banner>
          )}
          <QuestionPresentation value={historicalPresentation.questionPermit}>
            {historicalPresentation.allowed && (readingGroup ? (
              <ReadingWorkspace
                key={`reading:${reviewKey}:${readingGroup.key}`}
                group={readingGroup}
                currentId={current.id}
                submitted
                verdictOf={(questionId) => assessmentByQuestion.get(questionId)?.verdict ?? verdictTone(feedbackByQuestion.get(questionId)?.result)}
                answered={answered}
                onJump={jumpToQuestion}
                onOpenQuestion={jumpToQuestion}
                focus={materialFocus}
              >
                {renderReviewCard(current, submittedAttempt)}
              </ReadingWorkspace>
            ) : (
              renderReviewCard(current, submittedAttempt)
            ))}
          </QuestionPresentation>
          {historicalPresentation.allowed && !review && (
            <p className={reviewError ? 'wbv2-error' : 'wbv2-confirm-text'} role={reviewError ? 'alert' : 'status'}>
              {reviewError ?? '正在读取自评与申诉…'}
              {reviewError && (
                <button type="button" className="wbv2-jump" onClick={() => { setReviewLoad(undefined); reloadReview((c) => c + 1); }}>
                  重试
                </button>
              )}
            </p>
          )}
          {solutionEligible && !solutionPresentation.allowed && historicalPresentation.allowed && (
            <p className={solutionPresentation.error ? 'wbv2-error' : 'wbv2-attach-note info'} role={solutionPresentation.error ? 'alert' : 'status'}>
              {solutionPresentation.error ?? '正在准备参考答案与解析…'}
              {solutionPresentation.error && <button type="button" className="wbv2-jump" onClick={solutionPresentation.retry}>重试</button>}
            </p>
          )}
          {currentMistake && current && (
            <Disclosure className="wbv2-more-review" variant="card" summary="更多复盘方式">
              <MistakeVariantBar
                key={`${submittedAttempt.id}:${current.id}`}
                paperId={paperId}
                attemptId={submittedAttempt.id}
                attemptRev={submittedAttempt.rev}
                questionId={current.id}
                questionIndex={index}
                questionPrompt={current.prompt}
                onCite={onCiteToCompanion}
                onNavigate={onNavigateQuestion}
              />
              <div className="wbv2-variant-row">
                <Button variant="tonal" size="sm" aria-haspopup="dialog" aria-expanded={backtraceOpen} onClick={() => setBacktraceOpen(true)}>
                  历史练习对照{currentBacktraceHits > 0 ? ` (${currentBacktraceHits})` : ''}
                </Button>
              </div>
              <AdversarialPracticeCard
                key={`adv:${submittedAttempt.id}:${current.id}`}
                paperId={paperId}
                itemId={current.id}
                attemptId={submittedAttempt.id}
                questionId={currentDualBacktrace?.target?.questionId}
                conceptId={currentDualBacktrace?.target?.conceptIds?.[0]}
              />
              <DualBacktraceDrawer
                key={`${paperId}:${current.id}`}
                open={backtraceOpen}
                onClose={() => setBacktraceOpen(false)}
                paperId={paperId}
                questionId={current.id}
                questionNumber={index + 1}
                initialData={currentDualBacktrace}
                onCite={onCiteToCompanion}
                onNavigateQuestion={onNavigateQuestion}
              />
            </Disclosure>
          )}
        </>
      )}

      {confirmingSubmit && !submittedAttempt && (
        <div className="wbv2-confirm" role="group" aria-label="确认交卷" tabIndex={-1} ref={submitConfirmation}>
          {answered.size < total && <p>还有 {total - answered.size} 题留空。</p>}
          {(preSubmitLoading || preSubmitUnavailable) && <p role="status">{preSubmitLoading ? '正在自检，可以现在交卷。' : '这次自检暂时不可用，仍可交卷。'}</p>}
          {preSubmit.length > 0 && <ul>{preSubmit.map(pitfall => (
            <li key={pitfall.text}>{pitfall.text}{' '}
              {pitfall.anchors.map(anchor => <Button key={anchor.itemId} variant="text" size="sm"
                onClick={() => { closeSubmitCard(); jumpToQuestion(anchor.itemId); }}>第 {anchor.number} 题</Button>)}
            </li>
          ))}</ul>}
          {modelGradingIds.length > 0 ? <p>模型批改会把 {modelGradingIds.length} 道已选题的题目、共用阅读材料、
            评分要求、你的作答和手写图发给{assessmentSettings?.model ? ` ${assessmentSettings.model} ` : '已选模型'}。
            选择「只保存作答」时，这些题只记录答案。</p>
            : modelGradingItems.length > 0 && <p>这些题会只保存作答。</p>}
          <div className="wbv2-confirm-actions">
            {modelGradingIds.length > 0 && <Button variant="filled" size="sm" disabled={submissionBlocked}
              onClick={() => { closeSubmitCard(); void submit(true); }}>交卷并请已选模型批改</Button>}
            <Button variant={modelGradingIds.length ? 'tonal' : 'filled'} size="sm" disabled={submissionBlocked}
              onClick={() => { closeSubmitCard(); void submit(); }}>
              {modelGradingItems.length ? '只保存作答' : preSubmitLoading ? '直接交卷' : answered.size < total ? '交已做部分' : '交卷'}
            </Button>
            <Button variant="text" size="sm" onClick={() => {
              closeSubmitCard();
              const blank = questions.find(q => !answered.has(q.id));
              if (blank) jumpToQuestion(blank.id);
            }}>回去看</Button>
          </div>
        </div>
      )}

      {!submittedAttempt && (
        <div className="wbv2-bottom-dock">
          {attachments.lock.uploading > 0 && (
            <Banner
              tone="info"
              action={otherBlockedIndex >= 0 ? <Button variant="text" size="sm" onClick={() => go(otherBlockedIndex)}>前往第 {otherBlockedIndex + 1} 题</Button> : undefined}
            >
              尚有 {attachments.lock.uploading} 张手写图正在上传，完成后即可交卷。
            </Banner>
          )}
          {attachments.lock.failed > 0 && (
            <Banner
              tone="danger"
              action={otherBlockedIndex >= 0 ? <Button variant="text" size="sm" onClick={() => go(otherBlockedIndex)}>前往第 {otherBlockedIndex + 1} 题</Button> : undefined}
            >
              有 {attachments.lock.failed} 张图片上传失败，请重试或移除后再交卷。
            </Banner>
          )}
          {queuedOffline && (
            <Banner tone="sage">已离线保存本次作答，恢复联网后会自动提交并判分。</Banner>
          )}
          {error && <p className="wbv2-error" role="alert">{error}</p>}
          {sitting?.frozen && !busy && !queuedOffline && (
            <p className="wbv2-confirm-text" role="status">交卷回执待确认，重试会发送同一次作答。</p>
          )}
          {watermark.notice}
          <FloatingToolbar ariaLabel="做题操作" className="wbv2-floating-submit">
            {current && !sitting?.frozen && (
              <Button
                variant={flaggedItems.has(current.id) ? 'danger' : 'text'}
                size="sm"
                aria-pressed={flaggedItems.has(current.id)}
                onClick={() => toggleFlag(current.id)}
              >
                {flaggedItems.has(current.id) ? '取消存疑' : '存疑'}
              </Button>
            )}
            {index < total - 1 && (
              <Button variant="tonal" size="sm" onClick={() => go(index + 1, true)}>
                下一题 ›
              </Button>
            )}
            <Button
              variant="filled"
              loading={busy}
              disabled={submissionBlocked || confirmingSubmit}
              onClick={beginSubmit}
            >
              {busy ? '交卷中…' : sitting?.frozen ? '重试交卷' : '交卷'}
            </Button>
          </FloatingToolbar>
        </div>
      )}
      {submittedAttempt && actionError && <p className="wbv2-error" role="alert">{actionError}</p>}
    </div>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { deletedSubmission, requestId, submissionId, type Settings } from '../api.ts';
import { forTask, selectedRoute } from '../model-route.ts';
import type { Resource } from '../workspace.tsx';
import { QuestionPresentation, useWorkbookPresentation } from '../workbook-presentation.tsx';
import { useDraftWatermark } from '../draft-watermark.tsx';
import { bindDeletionWatermark, observedDeletionWatermark, subscribeDeletionWatermark } from '../deletion-watermark.ts';
import { freezeSubmission, readFrozenSubmission } from '../workbook-submission.ts';
import { handleInternalLinkClick } from '../shared/safe-navigation.ts';
import { draftRaw, draftStorageKey, emptyItem, priorScratch, readDraft, retireDraft, sameGeneration, writeDraft, type ItemState, type SittingDraft } from './sitting-draft.ts';
import { ApiError, assessRubric, isNotFound, loadPaper, loadPreSubmitPitfalls, loadReviewActions, markCorrected, submitAttempt } from './api.ts';
import type {
  CompanionCitation,
  Confidence,
  DualBacktraceResult,
  L0Source,
  OpenedHintState,
  QuestionAttachmentsPayload,
  SavedTakeawayState,
  PreSubmitPitfall,
  PreSubmitRevisionPayload,
  WorkbookReviewActions,
  WorkbookV2Assessment,
  WorkbookV2Attempt,
  WorkbookV2Detail,
} from './types.ts';
import { usePaperAttachments } from './QuestionAttachmentUploader.tsx';
import { Disclosure } from '../components/Disclosure.tsx';
import { FocusedQuestionCard } from './FocusedQuestionCard.tsx';
import { ExamTimeValueBar } from './ExamTimeValueBar.tsx';
import { PreSubmitCheckCard } from './PreSubmitCheckCard.tsx';
import { DualBacktraceDrawer } from './DualBacktraceDrawer.tsx';
import { AdversarialPracticeCard } from '../adversarial-practice.tsx';
import { authorIqdbQuestions, describeAuthoringError, describeAuthoringOrigin } from './api.ts';
import { AuthoringFeedback } from '../AuthoringFeedback.tsx';

type PreSubmitAnchorState = {
  readonly paperRev: number;
  readonly originalAnswer: string;
};

export function WorkbookSurface({
  paperId,
  initialPaper,
  l0Sources,
  dualBacktraceByQuestion,
  onCiteToCompanion,
  onNavigateQuestion,
  modelSettings,
  printHref,
}: {
  paperId: string;
  initialPaper?: WorkbookV2Detail | undefined;
  l0Sources?: Record<string, L0Source> | undefined;
  dualBacktraceByQuestion?: Record<string, DualBacktraceResult> | undefined;
  onCiteToCompanion?: ((citation: CompanionCitation) => void) | undefined;
  onNavigateQuestion?: ((href: string) => void) | undefined;
  modelSettings?: Resource<Settings> | undefined;
  printHref?: string | undefined;
}) {
  const [paper, setPaper] = useState<WorkbookV2Detail | null>(() => initialPaper ?? null);
  const [loadError, setLoadError] = useState('');
  const [loadVersion, setLoadVersion] = useState(0);
  const [index, setIndex] = useState(0);
  const [sitting, setSitting] = useState<SittingDraft | null>(null);
  const savedRaw = useRef<string | null>(null);
  const pendingDraftRef = useRef<{ paperId: string; draft: SittingDraft } | null>(null);
  const draftTimerRef = useRef<number | null>(null);
  const [draftError, setDraftError] = useState('');
  const [checkingDraft, setCheckingDraft] = useState(true);
  const [attachmentWarning, setAttachmentWarning] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const watermark = useDraftWatermark();
  const deletionGeneration = useSyncExternalStore(subscribeDeletionWatermark, observedDeletionWatermark);
  const items = sitting?.items ?? {};
  const submitLock = useRef(false);
  const [confirmingBlanks, setConfirmingBlanks] = useState(false);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const blankConfirmation = useRef<HTMLDivElement>(null);
  const justSubmitted = useRef(false);
  const [openedHints, setOpenedHints] = useState<Record<string, OpenedHintState>>({});
  const [savedTakeaways, setSavedTakeaways] = useState<Record<string, SavedTakeawayState | null>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [submittedAttempt, setSubmittedAttempt] = useState<WorkbookV2Attempt | null>(null);
  const reviewAttemptId = submittedAttempt?.id;
  const reviewKey = `${paperId}:${reviewAttemptId ?? ''}:${submittedAttempt?.rev ?? ''}`;
  const [reviewReload, reloadReview] = useState(0);
  const [reviewLoad, setReviewLoad] = useState<{ key: string; data?: WorkbookReviewActions; error?: string }>();
  useEffect(() => {
    if (!reviewAttemptId) return;
    const controller = new AbortController();
    void loadReviewActions(paperId, reviewAttemptId, controller.signal).then(data => {
      if (!controller.signal.aborted) setReviewLoad({ key: reviewKey, data });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setReviewLoad({ key: reviewKey, error: error instanceof Error ? error.message : '无法读取自评与申诉。' });
    });
    return () => controller.abort();
  }, [paperId, reviewAttemptId, reviewKey, reviewReload]);
  const review = reviewLoad?.key === reviewKey ? reviewLoad.data : undefined;
  const reviewError = reviewLoad?.key === reviewKey ? reviewLoad.error : undefined;
  const updateReview = (update: (data: WorkbookReviewActions) => WorkbookReviewActions) => {
    setReviewLoad(previous => previous?.key === reviewKey && previous.data
      ? { key: reviewKey, data: update(previous.data) } : previous);
  };
  const flaggedItems = new Set(sitting?.flaggedIds ?? []);
  const [pitfalls, setPitfalls] = useState<readonly PreSubmitPitfall[]>([]);
  const [preSubmitCardOpen, setPreSubmitCardOpen] = useState(false);
  const [preSubmitAnchors, setPreSubmitAnchors] = useState<Record<string, PreSubmitAnchorState>>({});
  const [focusItemId, setFocusItemId] = useState<string | null>(null);
  const attachments = usePaperAttachments(paperId);
  const assessmentSettings = modelSettings?.data && forTask(modelSettings.data, 'assessment');
  const [assessingItem, setAssessingItem] = useState<string | null>(null);
  const [correctingItem, setCorrectingItem] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [variantBusy, setVariantBusy] = useState<'default' | 'force' | null>(null);
  const [variantError, setVariantError] = useState<ReturnType<typeof describeAuthoringError> | null>(null);
  const [variantOrigin, setVariantOrigin] = useState<string | null>(null);
  const [variantResult, setVariantResult] = useState<{ href: string; prompt?: string | undefined; hasPaper: boolean } | null>(null);
  const [variantInteractive, setVariantInteractive] = useState(false);
  const [backtraceOpen, setBacktraceOpen] = useState(false);
  const activePaperIdRef = useRef(paperId);
  activePaperIdRef.current = paperId;
  const refreshAbortRef = useRef<AbortController | null>(null);

  const allQuestions = !submittedAttempt ? paper?.questions ?? [] : submittedAttempt.questions ??
    (typeof submittedAttempt.paperRev === 'number' && submittedAttempt.paperRev === paper?.revision ? paper.questions : []);
  const questions = !submittedAttempt && sitting?.focusIds.length
    ? allQuestions.filter(question => sitting.focusIds.includes(question.id))
    : allQuestions;
  const total = questions.length;
  const current = questions[index];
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
  const correctedItemIds = useMemo(
    () => new Set(submittedAttempt?.correctedItemIds ?? []),
    [submittedAttempt],
  );
  const correctionItemIds = useMemo(
    () => new Set(submittedAttempt?.correctionItemIds ?? []),
    [submittedAttempt],
  );
  const answeringItems = useMemo(
    () => (current && !submittedAttempt ? [current.id] : []),
    [current, submittedAttempt],
  );
  const questionPresentation = useWorkbookPresentation(paperId, paper?.revision, answeringItems);
  const historicalItems = useMemo(
    () => (current && submittedAttempt ? [current.id] : []),
    [current, submittedAttempt],
  );
  const historicalPresentation = useWorkbookPresentation(
    paperId,
    submittedAttempt?.paperRev,
    historicalItems,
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
    paperId,
    submittedAttempt?.paperRev,
    solutionItems,
    submittedAttempt ? { kind: 'solution', attempt: submittedAttempt } : undefined,
  );

  useEffect(() => {
    refreshAbortRef.current?.abort();
    setIndex(0);
    setError('');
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
    setConfirmingBlanks(false);
    setPitfalls([]);
    setPreSubmitCardOpen(false);
    setPreSubmitAnchors({});
    setFocusItemId(null);
    setBacktraceOpen(false);
    setVariantBusy(null);
    setVariantError(null);
    setVariantOrigin(null);
    setVariantResult(null);
    setVariantInteractive(false);
    attachments.resetAll();

    if (initialPaper && initialPaper.id === paperId) {
      setPaper(initialPaper);

    } else {
      setPaper(null);
    }

    const controller = new AbortController();
    loadPreSubmitPitfalls(paperId, controller.signal)
      .then((loaded) => {
        if (!controller.signal.aborted && activePaperIdRef.current === paperId) setPitfalls(loaded);
      })
      .catch(() => {
        if (!controller.signal.aborted && activePaperIdRef.current === paperId) setPitfalls([]);
      });

    if (!initialPaper || initialPaper.id !== paperId) {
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
    }
    return () => {
      controller.abort();
      refreshAbortRef.current?.abort();
    };
  }, [paperId, initialPaper, attachments.resetAll, loadVersion]);

  useEffect(() => {
    if (!paper || !checkingDraft || !watermark.ready) return;
    const loaded = paper;
    let active = true;
    const raw = draftRaw(paperId);
    const stored = readDraft(raw, loaded);
    const params = new URLSearchParams(location.search), requestedId = params.get('attempt'), requestedItem = params.get('item');
    const received = paper.attempts?.find(attempt => attempt.requestId === stored?.requestId);
    const selected = paper.attempts?.find(attempt => attempt.id === requestedId);
    if (requestedItem && !selected?.questions?.some(question => question.id === requestedItem)) { setLoadError('这道原题当前无法打开。'); return; }
    const unchanged = () => active && draftRaw(paperId) === raw;

    async function restore() {
      let recoverable = stored && !received ? stored : null;
      let expected = raw;
      try {
        if (recoverable?.frozen) {
          const id = recoverable.requestId;
          const current = () => unchanged() && sameGeneration(id);
          const body = await readFrozenSubmission(paperId, id, current);
          if (!active) return;
          if (!current()) throw new Error('草稿或删除状态已变化。');
          if (body && (body.requestId !== id || body.deletionWatermark !== deletionGeneration))
            throw new Error('无法核对原交卷请求。');
          if (!body) {
            // No request can leave the browser before the immutable body is present.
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
        const { focusIds, currentId } = recoverable;
        const focused = focusIds.length ? loaded.questions.filter(question => focusIds.includes(question.id)) : loaded.questions;
        setIndex(Math.max(0, focused.findIndex(question => question.id === currentId)));
      }
      setSubmittedAttempt(selected ?? received ?? (!recoverable ? loaded.attempts?.[0] : undefined) ?? null);
      if (requestedItem) {
        const at = (selected?.questions ?? loaded.questions ?? []).findIndex(question => question.id === requestedItem);
        setIndex(Math.max(0, at));
        setFocusItemId(requestedItem);
      }
      setCheckingDraft(false);
    }
    void restore();
    return () => { active = false; };
  }, [paper, paperId, checkingDraft, watermark.ready, deletionGeneration]);

  const clearPendingDraft = useCallback(() => {
    if (draftTimerRef.current !== null) { window.clearTimeout(draftTimerRef.current); draftTimerRef.current = null; }
    pendingDraftRef.current = null;
  }, []);

  const commitDraft = useCallback((targetPaperId: string, draft: SittingDraft) => {
    try {
      savedRaw.current = writeDraft(targetPaperId, savedRaw.current, draft);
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
    setPreSubmitAnchors({});
    setConfirmingBlanks(false);
    setPreSubmitCardOpen(false);
    attachments.resetAll();
    setDraftError('删除状态已变化，原草稿已清除。');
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

  const saveSitting = useCallback((next: SittingDraft, immediate = false) => {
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

  const newSitting = useCallback((focusIds: string[] = []): SittingDraft | null => {
    if (!watermark.ready || !paper) return null;
    try {
      return { requestId: submissionId(), revision: paper.revision ?? null, items: {}, focusIds,
        flaggedIds: [], currentId: null, frozen: false };
    } catch {
      setDraftError('暂时无法在此浏览器建立新草稿。');
      return null;
    }
  }, [paper, watermark.ready]);

  const hasAttachments = Object.values(attachments.itemsByQuestion).some(entries => entries.length > 0);
  useEffect(() => {
    if (checkingDraft || submittedAttempt || sitting?.frozen || submitLock.current || attachmentWarning) return;
    if (hasAttachments === Boolean(sitting?.hadAttachments)) return;
    const current = sitting ?? newSitting();
    if (current) saveSitting({ ...current, hadAttachments: hasAttachments });
  }, [checkingDraft, hasAttachments, sitting, submittedAttempt, attachmentWarning, newSitting, saveSitting]);

  const patchItem = useCallback((itemId: string, patch: Partial<ItemState>) => {
    const currentSitting = sitting ?? newSitting();
    if (!currentSitting || currentSitting.frozen || submitLock.current) return;
    const previous = currentSitting.items[itemId] ?? emptyItem();
    const imported = !paper?.attempts?.length && previous.scratch === undefined ? priorScratch(paperId, itemId) : '';
    saveSitting({ ...currentSitting, currentId: itemId,
      items: { ...currentSitting.items, [itemId]: { ...previous, ...(imported && { scratch: imported }), ...patch } } });

  }, [sitting, newSitting, saveSitting, paper, paperId]);

  const handleOpenedHintChange = useCallback((itemId: string, next: OpenedHintState) => {
    setOpenedHints((previous) => ({ ...previous, [itemId]: next }));
  }, []);

  const handleSavedTakeawayChange = useCallback((itemId: string, next: SavedTakeawayState | null) => {
    setSavedTakeaways((previous) => ({ ...previous, [itemId]: next }));
  }, []);

  const answered = useMemo(
    () =>
      new Set(
        questions
          .filter(
            (question) =>
              (items[question.id]?.answer ?? '').trim() !== '' ||
              (attachments.summariesByQuestion[question.id]?.done ?? 0) > 0,
          )
          .map((question) => question.id),
      ),
    [questions, items, attachments.summariesByQuestion],
  );

  const toggleFlag = (itemId: string) => {
    const currentSitting = sitting ?? newSitting();
    if (!currentSitting || currentSitting.frozen || submitLock.current) return;
    const flaggedIds = currentSitting.flaggedIds.includes(itemId)
      ? currentSitting.flaggedIds.filter(id => id !== itemId)
      : [...currentSitting.flaggedIds, itemId];
    saveSitting({ ...currentSitting, flaggedIds, currentId: itemId });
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
    if (total <= 1) return;
    function onKeyDown(event: KeyboardEvent) {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented || event.isComposing) return;
      const t = event.target instanceof HTMLElement ? event.target : null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if (event.key === 'ArrowLeft' && index > 0) { event.preventDefault(); go(index - 1, true); }
      else if (event.key === 'ArrowRight' && index < total - 1) { event.preventDefault(); go(index + 1, true); }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [go, index, total]);

  const submit = useCallback(async () => {
    if (!paper || !watermark.ready || attachments.lock.locked || submitLock.current || submittedAttempt || attachmentWarning) return;
    if (!sitting?.frozen && !answered.size) return;
    if (!flushDraft()) return;
    const active = sitting ?? newSitting();
    if (!active || draftRaw(paperId) !== savedRaw.current || !sameGeneration(active.requestId)) return;
    if (!active.frozen && !saveSitting({ ...active, frozen: true }, true)) return;
    const frozenRaw = savedRaw.current;
    submitLock.current = true;
    setBusy(true);
    setError('');
    try {
      const answers: Record<string, string | null> = {};
      const confidence: Record<string, number> = {};
      const questionAttachments: QuestionAttachmentsPayload = {};
      for (const question of questions) {
        const item = items[question.id];
        answers[question.id] = item?.answer.trim() ? item.answer.trim() : null;
        if (item?.confidence) confidence[question.id] = item.confidence;
        const done = (attachments.itemsByQuestion[question.id] ?? [])
          .filter((entry) => entry.state.phase === 'done')
          .map((entry) => (entry.state.phase === 'done' ? { originalId: entry.state.originalId, rev: entry.state.rev } : null))
          .filter((entry): entry is { originalId: string; rev: number } => entry !== null);
        if (done.length) questionAttachments[question.id] = done;
      }
      const isSealed = paper.sealedPractice === true;
      const body = {
        requestId: active.requestId,
        answers,
        ...(Object.keys(confidence).length ? { confidence } : {}),
        ...(Object.keys(questionAttachments).length ? { questionAttachments } : {}),
        ...(!isSealed && paper.revision !== undefined ? { paperRev: paper.revision } : {}),
      };
      const paperRev = paper.revision;
      const preSubmitRevisions = isSealed || paperRev === undefined ? [] : Object.entries(preSubmitAnchors)
        .filter(([itemId, anchor]) => paperRev === anchor.paperRev && (items[itemId]?.answer ?? '').trim() !== anchor.originalAnswer)
        .map(([itemId, anchor]): PreSubmitRevisionPayload => ({
          draftRequestId: active.requestId,
          paperRev,
          itemId,
          originalAnswer: anchor.originalAnswer,
        }));
      const requestBody = !isSealed && preSubmitRevisions.length ? { ...body, preSubmitRevisions } : body;
      const currentSitting = () => activePaperIdRef.current === paperId &&
        draftRaw(paperId) === frozenRaw && sameGeneration(active.requestId);
      const immutable = active.frozen
        ? await readFrozenSubmission(paperId, active.requestId, currentSitting)
        : await freezeSubmission(paperId, active.requestId, currentSitting, () => ({
          ...requestBody, deletionWatermark: bindDeletionWatermark(active.requestId),
        }));
      if (!immutable || !currentSitting()) throw new Error('无法核对原交卷请求，请重新打开试卷。');
      const next = await submitAttempt(paperId, immutable);
      const received = next?.attempts?.find(attempt => attempt.requestId === active.requestId);
      if (!received || next.id !== paperId || (immutable.paperRev !== undefined && received.paperRev !== immutable.paperRev)) {
        throw new Error('尚未收到本次交卷回执，可重试原提交。');
      }
      if (frozenRaw) retireDraft(paperId, frozenRaw, active.requestId);
      if (activePaperIdRef.current !== paperId || !sameGeneration(active.requestId)) return;
      savedRaw.current = draftRaw(paperId);
      justSubmitted.current = true;
      setSitting(null);
      setSubmittedAttempt(received);
      setPaper(next);
      setIndex(0);
      setPreSubmitAnchors({});
      setPreSubmitCardOpen(false);
      setConfirmingBlanks(false);
      attachments.resetAll();
    } catch (caught: unknown) {
      if (isNotFound(caught)) {
        setError('当前试卷无法接收作答，请重新打开试卷。');
      } else if (deletedSubmission(caught)) {
        if (frozenRaw) retireDraft(paperId, frozenRaw, active.requestId);
        savedRaw.current = draftRaw(paperId);
        setSitting(null);
        setPreSubmitAnchors({});
        attachments.resetAll();
        setError('删除状态已变化，原草稿已清除。');
      } else {
        setError(caught instanceof Error ? caught.message : '交卷失败，请重试。');

      }
    } finally {
      submitLock.current = false;
      setBusy(false);
    }
  }, [paper, watermark.ready, attachments, submittedAttempt, attachmentWarning, sitting, newSitting, saveSitting, flushDraft, questions, items, paperId, preSubmitAnchors, answered.size]);

  function beginSubmit() {
    if (sitting?.frozen) { void submit(); return; }
    if (!answered.size || busy || confirmingBlanks) return;
    if (answered.size < total) setConfirmingBlanks(true);
    else continueSubmit();
  }

  function continueSubmit() {
    setConfirmingBlanks(false);
    if (pitfalls.length > 0 && !paper?.sealedPractice) setPreSubmitCardOpen(true);
    else void submit();
  }

  function startRedo(focusIds: string[]) {
    const next = newSitting(focusIds);
    if (!next || !saveSitting(next, true)) return;
    setIndex(0);
    setError('');
    setActionError('');
    setAttachmentWarning(false);
    setSubmittedAttempt(null);
    setOpenedHints({});
    setSavedTakeaways({});
    setPreSubmitAnchors({});
    attachments.resetAll();
    const url = new URL(location.href);
    url.searchParams.delete('attempt'); url.searchParams.delete('item');
    history.replaceState(history.state, '', url);
    reviewHeading.current?.scrollIntoView({ block: 'start' });
  }

  function selectAttempt(attempt: WorkbookV2Attempt) {
    setIndex(0);
    setActionError('');
    setConfirmingDiscard(false);
    setSubmittedAttempt(attempt);
    const url = new URL(location.href);
    url.searchParams.set('attempt', attempt.id); url.searchParams.delete('item');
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
    setPreSubmitAnchors({});
    setError('');
    attachments.resetAll();
    const latest = paper?.attempts?.[0];
    if (latest) selectAttempt(latest);
    else setIndex(0);
  }

  const jumpToQuestion = useCallback((itemId: string) => {
    const nextIndex = questions.findIndex((question) => question.id === itemId);
    if (nextIndex < 0) return;
    setPreSubmitCardOpen(false);
    go(nextIndex);
    setFocusItemId(itemId);
  }, [questions, go]);

  const inspectPreSubmitAnchor = useCallback((itemId: string) => {
    const paperRev = paper?.revision;
    if (
      paper?.sealedPractice !== true &&
      paperRev !== undefined &&
      preSubmitAnchors[itemId] === undefined &&
      (items[itemId]?.answer ?? '').trim() !== ''
    ) {
      setPreSubmitAnchors((previous) => {
        if (previous[itemId] !== undefined) return previous;
        return {
          ...previous,
          [itemId]: { paperRev, originalAnswer: (items[itemId]?.answer ?? '').trim() },
        };
      });
    }
    jumpToQuestion(itemId);
  }, [paper?.revision, paper?.sealedPractice, preSubmitAnchors, items, jumpToQuestion]);

  const refreshPaper = useCallback(async () => {
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    const requestedPaperId = paperId;
    const next = await loadPaper(requestedPaperId, controller.signal);
    if (controller.signal.aborted || activePaperIdRef.current !== requestedPaperId) return;
    setPaper(next);
    setSubmittedAttempt((previous) => {
      if (!previous) return next.attempts?.[0] ?? null;
      return next.attempts?.find((attempt) => attempt.id === previous.id) ?? next.attempts?.[0] ?? null;
    });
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
      setSubmittedAttempt((previous) =>
        next.attempts?.find((attempt) => attempt.id === previous?.id) ?? next.attempts?.[0] ?? null,
      );
    } catch (caught: unknown) {
      setActionError(
        caught instanceof ApiError
          ? caught.message
          : caught instanceof Error ? caught.message : '批改没有完成。',
      );
    } finally {
      setAssessingItem(null);
    }
  }, [submittedAttempt, assessingItem, assessmentSettings, paperId]);

  const handleCorrect = useCallback(async (itemId: string, attemptRev: number) => {
    if (!submittedAttempt || correctingItem) return;
    setActionError('');
    setCorrectingItem(itemId);
    try {
      await markCorrected(paperId, submittedAttempt.id, {
        requestId: requestId(),
        attemptRev,
        itemId,
      });
      await refreshPaper();
    } catch (caught: unknown) {
      setActionError(
        deletedSubmission(caught)
          ? '删除状态已变化，请重新打开原作答。'
          : '未能记录订正。请重新打开原作答或重试。',
      );
    } finally {
      setCorrectingItem(null);
    }
  }, [submittedAttempt, correctingItem, paperId, refreshPaper]);

  const handleMistakeVariant = useCallback(async (forceGenerate = false) => {
    if (!current || !submittedAttempt || variantBusy !== null) return;
    setVariantBusy(forceGenerate ? 'force' : 'default');
    setVariantError(null);
    setVariantOrigin(null);
    setVariantResult(null);
    setVariantInteractive(false);
    try {
      const result = await authorIqdbQuestions({
        requestId: requestId(),
        mode: 'mistake_variant',
        sourceQuestionId: current.id,
        attemptId: submittedAttempt.id,
        count: 1,
        issuePaper: true,
        format: 'auto',
        ...(forceGenerate ? { forceGenerate: true } : {}),
      });
      setVariantOrigin(describeAuthoringOrigin(result));
      setVariantInteractive(result.questions.some(question => question.format === 'interactive'));
      const paperHref = result.paperHref || (result.paperId ? `/papers/${encodeURIComponent(result.paperId)}` : '');
      const href = paperHref || result.questions[0]?.href;
      if (!href) throw new Error('变式回执未包含可打开的练习。');
      const prompt = result.questions[0]?.prompt?.trim();
      setVariantResult({
        href,
        hasPaper: Boolean(paperHref),
        ...(prompt ? { prompt } : {}),
      });
      // The result remains visible until the learner opens the new activity.
    } catch (failure) {
      setVariantError(describeAuthoringError(failure));
    } finally {
      setVariantBusy(null);
    }
  }, [current, submittedAttempt, variantBusy]);

  useEffect(() => {
    if (!confirmingBlanks) return;
    blankConfirmation.current?.focus();
    blankConfirmation.current?.scrollIntoView({ block: 'center' });
  }, [confirmingBlanks]);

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

  useEffect(() => {
    setVariantError(null);
    setVariantOrigin(null);
    setVariantResult(null);
    setVariantInteractive(false);
    setBacktraceOpen(false);
  }, [paperId, current?.id]);

  if (loadError) {
    return <div className="wbv2"><p className="wbv2-error" role="alert">{loadError}</p><button type="button" className="tonal-button" onClick={() => setLoadVersion(value => value + 1)}>重新打开试卷</button></div>;
  }
  if (!paper) {
    return <div className="wbv2"><p className="wbv2-attach-note info">正在打开试卷…</p></div>;
  }

  if (checkingDraft) return <div className="wbv2">{watermark.notice ?? <p role="status">正在恢复答题进度…</p>}</div>;

  const currentItem = current ? (items[current.id] ?? emptyItem()) : emptyItem();
  const reviewAttachments = current && submittedAttempt ? submittedAttempt.questionAttachments?.[current.id] : undefined;
  const rawSubmittedAnswer = current && submittedAttempt?.answers ? submittedAttempt.answers[current.id] : undefined;
  const currentSubmittedAnswer =
    typeof rawSubmittedAnswer === 'string' || typeof rawSubmittedAnswer === 'number' || rawSubmittedAnswer === null
      ? rawSubmittedAnswer
      : undefined;
  const otherBlockedIndex =
    current && attachments.lock.locked
      ? questions.findIndex((question) => question.id !== current.id && attachments.lock.blockedItemIds.includes(question.id))
      : -1;
  const reviewExamTimeValue = submittedAttempt?.examTimeValue;
  const reviewFeedback = currentFeedback && solutionEligible && !solutionPresentation.allowed
    ? { ...currentFeedback, expected: null, explanation: null }
    : currentFeedback;

  const currentAssessment = current ? assessmentByQuestion.get(current.id) : undefined;
  const currentAppeal = current && review && Object.hasOwn(review.appeals, current.id) ? review.appeals[current.id] : undefined;
  const currentSelf = current && review && Object.hasOwn(review.selfEvaluations, current.id) ? review.selfEvaluations[current.id] : undefined;
  const currentReviewVerdict = currentAppeal?.status === 'resolved' && !currentAppeal.stale ? currentAppeal.resolution.verdict
    : currentAssessment?.verdict ?? currentFeedback?.result;
  const currentCorrected = current ? correctedItemIds.has(current.id) : false;
  const currentAssessEligible =
    submittedAttempt !== null &&
    current?.kind === 'rubric' &&
    (currentFeedback?.answer !== null && currentFeedback?.answer !== undefined) &&
    (currentAssessment === undefined || currentAssessment.verdict === 'pending') &&
    Boolean(assessmentSettings);
  const currentCorrection =
    submittedAttempt !== null &&
    current !== undefined &&
    currentFeedback !== undefined &&
    (currentCorrected || currentReviewVerdict === 'incorrect' || currentReviewVerdict === 'partial') &&
    currentFeedback.answer !== null && currentFeedback.answer !== undefined &&
    correctionItemIds.has(current.id) &&
    typeof submittedAttempt.rev === 'number'
      ? { attemptRev: submittedAttempt.rev, recorded: currentCorrected }
      : undefined;

  const currentMistake = submittedAttempt !== null && current !== undefined &&
    (currentReviewVerdict === 'incorrect' || currentReviewVerdict === 'partial');

  const currentDualBacktrace = current
    ? (currentFeedback?.dualBacktrace ??
      submittedAttempt?.dualBacktraceByQuestion?.[current.id] ??
      dualBacktraceByQuestion?.[current.id])
    : undefined;
  const currentBacktraceHits = currentDualBacktrace
    ? currentDualBacktrace.similarMistakes.length + currentDualBacktrace.independentSuccesses.length
    : 0;

  const attemptCurrentObject =
    submittedAttempt !== null &&
    typeof submittedAttempt.rev === 'number' &&
    Number.isSafeInteger(submittedAttempt.rev) &&
    submittedAttempt.rev > 0
      ? { kind: 'attempt' as const, id: submittedAttempt.id, rev: submittedAttempt.rev }
      : undefined;

  const retryIds = paper.questions.filter(question => {
    const appeal = review && Object.hasOwn(review.appeals, question.id) ? review.appeals[question.id] : undefined;
    const verdict = appeal?.status === 'resolved' && !appeal.stale ? appeal.resolution.verdict
      : assessmentByQuestion.get(question.id)?.verdict ?? feedbackByQuestion.get(question.id)?.result;
    return verdict === 'incorrect' || verdict === 'partial';
  }).map(question => question.id);
  const submissionBlocked = !watermark.ready || attachments.lock.locked || busy || attachmentWarning || (!sitting?.frozen && !answered.size);
  const viewedAttempt = submittedAttempt?.id ?? '';

  return (
    <div className="wbv2">
      <header className="wbv2-paper-head">
        <div>
          <h1 className="wbv2-paper-title" ref={reviewHeading} tabIndex={-1}>{paper.title || '试卷'}</h1>
          <p className="wbv2-progress">
            {submittedAttempt ? `作答回顾 · ${total} 题`
              : `${sitting?.focusIds.length ? '错题重做 · ' : ''}已答 ${answered.size} / ${total} 题`}
            {submittedAttempt?.preSubmitRevised === true && ' · 交卷前已自检'}
          </p>
        </div>
        <div className="wbv2-review-buttons">
          {!submittedAttempt && paper.attempts?.[0] && (
            <button type="button" className="text-button" disabled={busy || confirmingBlanks || preSubmitCardOpen}
              onClick={() => { if (paper.attempts?.[0]) selectAttempt(paper.attempts[0]); }}>查看上次作答</button>
          )}
          {printHref && <a className="text-button" href={printHref}>打印试卷</a>}
        </div>
      </header>
      {draftError && <div className="wbv2-error" role="status">
        {draftError}
        <button type="button" className="wbv2-jump" onClick={() => setLoadVersion(value => value + 1)}>重新打开</button>
      </div>}
      {submittedAttempt && (
        <section className="wbv2-review-summary" aria-label="本次作答">
          <div>
            <h2>已交卷</h2>
            {submittedAttempt.formalAssessment?.score ? (
              <p>整卷得分 {submittedAttempt.formalAssessment.score.earned} / {submittedAttempt.formalAssessment.score.maximum}</p>
            ) : submittedAttempt.total !== undefined && submittedAttempt.total > 0 &&
              typeof submittedAttempt.correctCount === 'number' ? (
              <p>自动核对答对 {submittedAttempt.correctCount} / {submittedAttempt.total}（原卷）</p>
            ) : <p>在下方逐题查看批改与参考答案。</p>}
            {submittedAttempt.formalAssessment?.state === 'queued' && (
              <button type="button" className="text-button" onClick={() =>
                void refreshPaper().catch(() => setActionError('暂时无法刷新批改进度。'))}>刷新批改进度</button>
            )}
            {submittedAttempt.formalAssessment?.reason && <p role="status">{submittedAttempt.formalAssessment.reason}</p>}
          </div>
          <div className="wbv2-review-controls">
            {(paper.attempts?.length ?? 0) > 1 && (
              <label className="field">
                <span id="wbv2-history-label">作答历史</span>
                <select aria-labelledby="wbv2-history-label" value={viewedAttempt} disabled={Boolean(assessingItem || correctingItem)}
                  onChange={event => {
                    const next = paper.attempts?.find(attempt => attempt.id === event.target.value);
                    if (next) selectAttempt(next);
                  }}>
                  {paper.attempts?.map((attempt, position, list) => (
                    <option key={attempt.id} value={attempt.id}>
                      第 {list.length - position} 次 · {new Date(attempt.submittedAt).toLocaleString('zh-CN')}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="wbv2-review-buttons">
              {sitting ? <><button type="button" className="tonal-button" onClick={() => {
                setConfirmingDiscard(false);
                setSubmittedAttempt(null);
                const next = (sitting.focusIds.length ? paper.questions.filter(question => sitting.focusIds.includes(question.id)) : paper.questions)
                  .findIndex(question => question.id === sitting.currentId);
                setIndex(Math.max(0, next));
                const url = new URL(location.href);
                url.searchParams.delete('attempt');
                history.replaceState(history.state, '', url);
              }}>继续草稿</button>
                {!sitting.frozen && <button type="button" className="text-button" onClick={() => setConfirmingDiscard(true)}>放弃草稿</button>}
              </> : <>
                {retryIds.length > 0 && <button type="button" className="tonal-button"
                  disabled={!watermark.ready || Boolean(assessingItem || correctingItem)}
                  onClick={() => startRedo(retryIds)}>重做错题（{retryIds.length}）</button>}
                <button type="button" className="text-button" disabled={!watermark.ready || Boolean(assessingItem || correctingItem)}
                  onClick={() => startRedo([])}>整卷重做</button>
              </>}
              <a className="text-button" href="/today">返回今天</a>
            </div>
          </div>
        </section>
      )}
      {submittedAttempt && (
        <ExamTimeValueBar
          value={reviewExamTimeValue}
          focusedItemId={current?.id}
          onJump={jumpToQuestion}
        />
      )}
      {confirmingDiscard && <div className="wbv2-confirm" role="group" aria-label="确认放弃草稿">
        <p>放弃后，本次未交卷的内容将被清除。</p>
        <div className="wbv2-confirm-actions">
          <button type="button" className="text-button danger" onClick={discardSitting}>确认放弃</button>
          <button type="button" className="text-button" onClick={() => setConfirmingDiscard(false)}>保留草稿</button>
        </div>
      </div>}
      {attachmentWarning && !submittedAttempt && <div className="wbv2-confirm" role="status">
        <p>这次作答曾添加手写图。刷新后需要重新选择图片。</p>
        <button type="button" className="text-button" onClick={() => setAttachmentWarning(false)}>已核对，继续作答</button>
      </div>}
      {total === 0 && submittedAttempt && <p className="wbv2-confirm-text" role="status">这次作答的原卷题面暂时无法打开。</p>}
      <div className="wbv2-topbar">
        <button type="button" className="wbv2-arrow" aria-label="上一题" disabled={index === 0} onClick={() => go(index - 1)}>
          ‹
        </button>
        <div className="wbv2-nav" role="group" aria-label="题目切换">
          {questions.map((question, order) => {
            const summary = attachments.summariesByQuestion[question.id];
            const questionFeedback = feedbackByQuestion.get(question.id);
            const questionAssessment = assessmentByQuestion.get(question.id);
            const isCorrected = correctedItemIds.has(question.id);
            const navVerdict = questionAssessment?.verdict ?? questionFeedback?.result;
            const flagged = !submittedAttempt && flaggedItems.has(question.id);
            const isAnswered = !submittedAttempt && answered.has(question.id);
            const classes = [
              'wbv2-num',
              isAnswered ? 'is-answered' : '',
              flagged ? 'is-flagged' : '',
              summary?.failed ? 'is-upload-error' : summary?.uploading ? 'is-uploading' : '',
              isCorrected
                ? 'is-correct'
                : navVerdict === 'correct'
                  ? 'is-correct'
                  : navVerdict === 'incorrect'
                  ? 'is-incorrect'
                  : navVerdict === 'partial'
                    ? 'is-partial'
                  : '',
            ]
              .filter(Boolean)
              .join(' ');
            return (
              <button
                key={question.id}
                type="button"
                aria-current={order === index ? 'step' : undefined}
                className={classes}
                onClick={() => go(order)}
                aria-label={[`第 ${order + 1} 题`, flagged ? '存疑' : '',
                  navVerdict === 'correct' ? '正确' : navVerdict === 'incorrect' ? '待订正'
                    : navVerdict === 'partial' ? '部分正确' : navVerdict === 'pending' ? '待批改'
                    : navVerdict === 'unanswered' ? '未作答' : isAnswered ? '已作答' : ''].filter(Boolean).join('，')}
              >
                {order + 1}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          className="wbv2-arrow"
          aria-label="下一题"
          disabled={index >= total - 1}
          onClick={() => go(index + 1)}
        >
          ›
        </button>
      </div>

      {current && !submittedAttempt && (
        <>
          {!questionPresentation.allowed && (
            <p className={questionPresentation.error ? 'wbv2-error' : 'wbv2-attach-note info'} role={questionPresentation.error ? 'alert' : 'status'}>
              {questionPresentation.error ?? '正在确认题面展示许可…'}
              {questionPresentation.error && (
                <button type="button" className="wbv2-jump" onClick={questionPresentation.retry}>
                  重试
                </button>
              )}
            </p>
          )}
          <QuestionPresentation value={questionPresentation.questionPermit}>
            {questionPresentation.allowed && (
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
                l0Source={l0Sources?.[current.id]}
                openedHint={openedHints[current.id]}
                onOpenedHintChange={handleOpenedHintChange}
                scratch={currentItem.scratch ?? (!paper.attempts?.length ? priorScratch(paperId, current.id) : '')}
                onScratchChange={value => patchItem(current.id, { scratch: value })}
                disabled={busy || !watermark.ready || sitting?.frozen === true}
                submitted={false}
                onCite={onCiteToCompanion}
              />
            )}
          </QuestionPresentation>
        </>
      )}

      {current && submittedAttempt && (
        <>
          {!historicalPresentation.allowed && (
            <p className={historicalPresentation.error ? 'wbv2-error' : 'wbv2-attach-note info'} role={historicalPresentation.error ? 'alert' : 'status'}>
              {historicalPresentation.error ?? '正在确认历史题面展示许可…'}
              {historicalPresentation.error && (
                <button type="button" className="wbv2-jump" onClick={historicalPresentation.retry}>
                  重试
                </button>
              )}
            </p>
          )}
          <QuestionPresentation value={historicalPresentation.questionPermit}>
            {historicalPresentation.allowed && (
              <FocusedQuestionCard
                key={`${reviewKey}:${current.id}`}
                paperId={paperId}
                paperRev={submittedAttempt.paperRev ?? paper.revision}
                index={index}
                total={total}
                question={current}
                answer=""
                onAnswer={() => {}}
                attachmentController={attachments}
                reviewAttachments={reviewAttachments}
                feedback={reviewFeedback}
                submittedAnswer={currentSubmittedAnswer}
                savedTakeaway={savedTakeaways[current.id]}
                onSavedTakeawayChange={handleSavedTakeawayChange}
                attemptId={submittedAttempt.id}
                attemptRev={submittedAttempt.rev}
                assessment={currentAssessment}
                assessEligible={currentAssessEligible}
                assessing={assessingItem === current.id}
                onAssess={currentAssessEligible ? () => void handleAssess(current.id) : undefined}
                assessmentDestination={assessmentSettings && { model: assessmentSettings.model, baseUrl: assessmentSettings.baseUrl }}
                correction={currentCorrection}
                reviewActions={review ? {
                  paperId, attemptId: submittedAttempt.id, itemId: current.id, self: currentSelf, appeal: currentAppeal,
                  suggestPartial: currentReviewVerdict === 'partial',
                  onSelf: value => updateReview(data => ({ ...data, selfEvaluations: { ...data.selfEvaluations, [current.id]: value } })),
                  onAppeal: value => {
                    updateReview(data => ({ ...data, appeals: { ...data.appeals, [current.id]: value } }));
                    if (value.status === 'resolved') void refreshPaper().catch(() => setActionError('复核结论已保存，卷面刷新失败。'));
                  },
                } : undefined}
                correctionBusy={correctingItem === current.id}
                onCorrect={currentCorrection ? () => void handleCorrect(current.id, currentCorrection.attemptRev) : undefined}
                submitted
                disabled
                onCite={onCiteToCompanion}
              />
            )}
          </QuestionPresentation>
          {historicalPresentation.allowed && !review && (
            <p className={reviewError ? 'wbv2-error' : 'wbv2-confirm-text'} role={reviewError ? 'alert' : 'status'}>
              {reviewError ?? '正在读取自评与申诉…'}
              {reviewError && <button type="button" className="wbv2-jump" onClick={() => {
                setReviewLoad(undefined);
                reloadReview(count => count + 1);
              }}>重试</button>}
            </p>
          )}
          {solutionEligible && !solutionPresentation.allowed && historicalPresentation.allowed && (
            <p className={solutionPresentation.error ? 'wbv2-error' : 'wbv2-attach-note info'} role={solutionPresentation.error ? 'alert' : 'status'}>
              {solutionPresentation.error ?? '正在确认参考答案与解析展示许可…'}
              {solutionPresentation.error && (
                <button type="button" className="wbv2-jump" onClick={solutionPresentation.retry}>
                  重试
                </button>
              )}
            </p>
          )}
          {currentMistake && (
            <div className="wbv2-variant">
              <div className="wbv2-variant-row">
                <button
                  type="button"
                  className="wbv2-action wbv2-action--primary"
                  disabled={variantBusy !== null}
                  onClick={() => void handleMistakeVariant(false)}
                >
                  {variantBusy === 'default' ? '正在准备同类题…' : '练一道同类题'}
                </button>
                {onCiteToCompanion && current && (
                  <button
                    type="button"
                    className="wbv2-action"
                    onClick={() => onCiteToCompanion({
                      kind: 'question', paperId, itemId: current.id, title: `第 ${index + 1} 题`,
                      excerpt: current.prompt.slice(0, 400),
                      ...(submittedAttempt ? { currentObject: { kind: 'attempt', id: submittedAttempt.id, rev: submittedAttempt.rev ?? 1 } } : {}),
                    })}
                  >
                    带这题问同伴
                  </button>
                )}
              </div>
              {variantBusy !== null && (
                <span className="wbv2-attach-note info" role="status">
                  {variantBusy === 'force'
                    ? '正在换一道新题，请稍候。'
                    : '正在依据这道错题准备同类练习，请稍候。'}
                </span>
              )}
              {(variantOrigin || variantResult) && (
                <div className="wbv2-variant-status" role="status">
                  <span>
                    {variantOrigin ?? '已备好同类题'}
                    {variantInteractive ? ' · 含交互画板题' : ''}
                    {variantResult?.prompt
                      ? ` · ${variantResult.prompt.replace(/\s+/g, ' ').slice(0, 80)}${variantResult.prompt.length > 80 ? '…' : ''}`
                      : ''}
                  </span>
                  {variantResult?.href && (
                    <a className="wbv2-jump" href={variantResult.href} onClick={event => handleInternalLinkClick(event, variantResult.href, onNavigateQuestion)}>
                      {variantResult.hasPaper ? '打开练习' : '查看题目'}
                    </a>
                  )}
                  <button
                    type="button"
                    className="wbv2-bt-link"
                    disabled={variantBusy !== null}
                    onClick={() => void handleMistakeVariant(true)}
                  >
                    {variantBusy === 'force' ? '正在换一题…' : '换一题'}
                  </button>
                </div>
              )}
              {variantError && <AuthoringFeedback error={variantError} className="wbv2-variant-error" linkClassName="wbv2-jump" />}
            </div>
          )}
          {currentMistake && current && (
            <Disclosure className="wbv2-more-review" variant="card" summary="更多复盘方式">
              <div className="wbv2-variant-row">
                <button
                  type="button"
                  className="wbv2-action wbv2-action--backtrace"
                  aria-haspopup="dialog"
                  aria-expanded={backtraceOpen}
                  onClick={() => setBacktraceOpen(true)}
                >
                  <span>双通道回溯</span>
                  {currentBacktraceHits > 0 && (
                    <span className="wbv2-bt-trigger-badge">{currentBacktraceHits}</span>
                  )}
                </button>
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

      {confirmingBlanks && (
        <div className="wbv2-confirm" role="group" aria-label="确认交卷" tabIndex={-1} ref={blankConfirmation}>
          <p>还有 {total - answered.size} 题未答。现在交卷吗？</p>
          <div className="wbv2-confirm-actions">
            <button type="button" className="primary-button" onClick={continueSubmit}>交卷并查看反馈</button>
            <button type="button" className="text-button" onClick={() => {
              setConfirmingBlanks(false);
              const blank = questions.find(question => !answered.has(question.id));
              if (blank) jumpToQuestion(blank.id);
            }}>继续作答</button>
          </div>
        </div>
      )}
      {preSubmitCardOpen && pitfalls.length > 0 && (
        <PreSubmitCheckCard
          pitfalls={pitfalls}
          onAnchor={inspectPreSubmitAnchor}
          onContinue={() => setPreSubmitCardOpen(false)}
          onConfirm={() => { setPreSubmitCardOpen(false); void submit(); }}
        />
      )}

      {!submittedAttempt && (
        <div className="wbv2-submitbar wbv2-submitbar--sticky">
          {attachments.lock.uploading > 0 && (
            <p className="lock-note" role="status">
              尚有 {attachments.lock.uploading} 张手写过程图正在上传，完成后即可交卷。
              {otherBlockedIndex >= 0 && (
                <button type="button" className="wbv2-jump" onClick={() => go(otherBlockedIndex)}>
                  前往第 {otherBlockedIndex + 1} 题
                </button>
              )}
            </p>
          )}
          {attachments.lock.failed > 0 && (
            <p className="lock-note" role="alert">
              有 {attachments.lock.failed} 张图片上传失败，请重试或移除后再交卷。
              {otherBlockedIndex >= 0 && (
                <button type="button" className="wbv2-jump" onClick={() => go(otherBlockedIndex)}>
                  前往第 {otherBlockedIndex + 1} 题
                </button>
              )}
            </p>
          )}
          {error && <p className="wbv2-error">{error}</p>}
          {sitting?.frozen && !busy && <p className="wbv2-confirm-text" role="status">
            交卷回执待确认。重试会发送同一次作答。
          </p>}
          <div className="main">
            <div className="wbv2-actionbar" role="group" aria-label="本题操作">
              {current && !sitting?.frozen && (
                <button type="button" className="wbv2-action" aria-pressed={flaggedItems.has(current.id)}
                  onClick={() => toggleFlag(current.id)}>
                  {flaggedItems.has(current.id) ? '取消存疑' : '标记存疑'}
                </button>
              )}
              {index < total - 1 && (
                <button type="button" className="wbv2-action" onClick={() => go(index + 1, true)}>下一题 ›</button>
              )}
            </div>
            <button type="button" className="wbv2-submit" disabled={submissionBlocked || confirmingBlanks || preSubmitCardOpen}
              onClick={beginSubmit}>
              {busy ? '交卷中…' : sitting?.frozen ? '重试交卷' : '交卷'}
            </button>
          </div>
          {watermark.notice}
        </div>
      )}
      {submittedAttempt && actionError && <p className="wbv2-error" role="alert">{actionError}</p>}
    </div>
  );
}

import { api, ApiError, apiUpload, deletedSubmission, requestId, submissionId } from '../api.ts';
import { notifyAccessChange, observedDeletionWatermark } from '../deletion-watermark.ts';
import { notifyTakeawayChange } from '../shared/takeaway-changes';
import { offlinePaperCacheKey, readGuardedValue, writeGuardedValue } from '../offline/client-store.ts';
import type { ItemPacing } from '../workbook-pacing.ts';
import type {
  AppealView, AttachmentReceipt, AttachmentScope, CodePublicSampleResult, DualBacktraceResult, L0Source, NearMissVerifyResult,
  ExamPacingMirror, OwnWordsConceptWitness, PacingReminder, PreSubmitPitfall, QuestionAttachmentsPayload, SelfEvaluationVerdict,
  SelfEvaluationView, TakeawayReview, WorkbookReviewActions, WorkbookV2Detail,
} from './types.ts';

export { requestId, submissionId, deletedSubmission, ApiError };
export { authorIqdbQuestions, describeAuthoringError, describeAuthoringOrigin } from '../api.ts';
export type { AuthorQuestionsInput, AuthorQuestionsResponse, AuthoredQuestionSummary } from '../api.ts';
export type { CompanionCitation } from './types.ts';

const enc = encodeURIComponent;
const paperPath = (paperId: string, suffix = '') => `/papers/${enc(paperId)}${suffix}`;
const attemptPath = (paperId: string, attemptId: string, suffix = '') =>
  `${paperPath(paperId)}/attempts/${enc(attemptId)}${suffix}`;
const getNoStore = <T>(path: string, signal?: AbortSignal) =>
  api<T>(path, { ...(signal ? { signal } : {}), cache: 'no-store' });
const post = <T>(path: string, body: object) => api<T>(path, { method: 'POST', body });

export async function loadPaper(paperId: string, signal?: AbortSignal): Promise<WorkbookV2Detail> {
  const cacheKey = offlinePaperCacheKey(paperId);
  const wm = observedDeletionWatermark();
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    const cached = await readGuardedValue<WorkbookV2Detail>(cacheKey, wm).catch(() => null);
    if (cached) return cached;
  }
  try {
    const detail = await getNoStore<WorkbookV2Detail>(paperPath(paperId), signal);
    if (detail?.id === paperId) void writeGuardedValue(cacheKey, detail, wm).catch(() => {});
    return detail;
  } catch (failure) {
    if (!(failure instanceof ApiError)) {
      const cached = await readGuardedValue<WorkbookV2Detail>(cacheKey, wm).catch(() => null);
      if (cached) return cached;
    }
    throw failure;
  }
}

export async function uploadAttachment(
  paperId: string,
  args: { file: File; itemId?: string; scope?: AttachmentScope; requestId?: string; signal?: AbortSignal },
  onProgress: (ratio: number) => void,
): Promise<AttachmentReceipt> {
  const form = new FormData();
  form.append('file', args.file, args.file.name);
  if (args.itemId) form.append('itemId', args.itemId);
  if (args.scope) form.append('scope', args.scope);
  if (args.requestId) form.append('requestId', args.requestId);
  return apiUpload(paperPath(paperId, '/attachments'), form, {
    signal: args.signal,
    onProgress,
    readReceipt(response, status) {
      const body = response as Partial<AttachmentReceipt> | null;
      if ((status !== 200 && status !== 201) || typeof body?.originalId !== 'string' || typeof body.rev !== 'number') {
        return;
      }
      return {
        originalId: body.originalId,
        rev: body.rev,
        url: typeof body.url === 'string' ? body.url : '',
        mimeType: typeof body.mimeType === 'string' ? body.mimeType : args.file.type,
        scope: body.scope === 'once' ? 'once' : 'inherit',
      };
    },
  });
}

export type SubmitAttemptBody = {
  requestId: string;
  focusIds?: string[];
  answers: Record<string, string | null>;
  questionAttachments?: QuestionAttachmentsPayload;
  confidence?: Record<string, number>;
  paperRev?: number;
  effectiveDurationMs?: number;
  pacing?: ItemPacing;
  preSubmitRevisions?: readonly {
    readonly draftRequestId: string;
    readonly paperRev: number;
    readonly itemId: string;
    readonly originalAnswer: string | readonly unknown[] | null;
  }[];
  assessmentConsent?: 'send-question-answer-rubric' | string[];
  assessmentDestination?: { providerId: string; baseUrl: string; model: string; protocol: string; accountRevision: string };
};
export const submitAttempt = (paperId: string, body: SubmitAttemptBody) =>
  post<WorkbookV2Detail>(paperPath(paperId, '/attempts'), body);
export const setAttemptTeaching = (paperId: string, attemptId: string, paperRev: number, attemptRev: number, enabled: boolean) =>
  post<WorkbookV2Detail>(attemptPath(paperId, attemptId, '/teaching'), { paperRev, attemptRev, enabled })
    .finally(notifyAccessChange);
export const loadPreSubmitCue = (paperId: string, rev: number, itemId: string, signal: AbortSignal) =>
  getNoStore<{ itemId: string; text: string; justGraduated: false } | null>(
    paperPath(paperId, `/items/${enc(itemId)}/inhibition?paperRev=${rev}`), signal,
  );
export const loadPreSubmitPitfalls = (paperId: string, signal?: AbortSignal) =>
  getNoStore<readonly PreSubmitPitfall[]>(paperPath(paperId, '/pre-submit-pitfalls'), signal);
export const loadExamPacingMirror = (paperId: string, signal: AbortSignal) =>
  getNoStore<ExamPacingMirror>(`/papers/exam-pacing?paperId=${enc(paperId)}`, signal);
export const loadOpeningReminder = (paperId: string, signal: AbortSignal) =>
  getNoStore<{ status?: 'unknown' | 'ready'; activeReminder: PacingReminder | null }>(
    `/papers/exam-pacing?paperId=${enc(paperId)}&view=opening&timeZone=${enc(Intl.DateTimeFormat().resolvedOptions().timeZone)}`, signal,
  );
export type AttemptPermission = {
  paperId: string; attemptId: string; revision: number; allowed: boolean; teaching: boolean;
  paperRev?: number; paperTeaching?: boolean; canGrantTeaching?: boolean; canEditTeaching?: boolean;
};
export const loadAttemptPermission = (paperId: string, attemptId: string, signal: AbortSignal) =>
  getNoStore<AttemptPermission>(attemptPath(paperId, attemptId, '/research-permission'), signal);
export const setAttemptResearch = (paperId: string, attemptId: string, revision: number, allowed: boolean) =>
  api<AttemptPermission>(attemptPath(paperId, attemptId, '/research-permission'), {
    method: 'PUT', body: { revision, allowed, requestId: requestId() },
  }).finally(notifyAccessChange);
export const savePacingReminder = (
  paperId: string, body: { requestId: string; attemptId: string; attemptRev: number; allowResearch: boolean },
) => post<{ id: string; rev: number; undo_token: string; line: string }>(paperPath(paperId, '/exam-pacing-reminder'), body)
  .finally(notifyAccessChange);
export const undoPacingReminder = (paperId: string, undoToken: string) =>
  post<{ status: 'undone'; id: string }>(paperPath(paperId, '/exam-pacing-reminder/undo'), { undo_token: undoToken })
    .finally(notifyAccessChange);
export const runCodePublicSample = (paperId: string, itemId: string, body: { answer: string }) =>
  post<CodePublicSampleResult>(paperPath(paperId, `/items/${enc(itemId)}/code-sample-run`), body);

export const assessRubric = (
  paperId: string,
  attemptId: string,
  body: {
    requestId: string; questionId: string; consent: 'send-question-answer-rubric'; providerBaseUrl: string;
    route?: { providerId: string; model: string; protocol: string; baseUrl: string; reasoningEffort: string };
    publicSearchQuery?: string;
    localOnly?: boolean;
    accountRevision?: string | undefined;
  },
) => post<WorkbookV2Detail>(attemptPath(paperId, attemptId, '/assessments'), body);
export const markCorrected = (
  paperId: string, attemptId: string,
  body: {
    requestId: string; attemptRev: number; itemId: string;
    correctedAnswer?: string; note?: string; purpose?: 'storage' | 'teaching';
  },
) => post<{ id: string; verdict?: string; correctedAnswer?: string | number; note?: string }>(
  attemptPath(paperId, attemptId, '/corrections'), body,
);

export const recheckCritique = (
  paperId: string,
  attemptId: string,
  body: {
    requestId: string; questionId: string; checkId: string; revisedAnswer: string;
    consent: 'send-question-answer-rubric'; providerBaseUrl: string;
    route?: { providerId: string; model: string; protocol: string; baseUrl: string; reasoningEffort: string };
  },
) => post<WorkbookV2Detail>(attemptPath(paperId, attemptId, '/critique-rechecks'), body);

export const saveTakeaway = async (
  paperId: string,
  attemptId: string,
  body: { requestId: string; attemptRev: number; itemId: string; text: string; concept?: OwnWordsConceptWitness | string },
) => {
  const saved = await post<{ id: string; rev: number; undo_token: string }>(attemptPath(paperId, attemptId, '/takeaways'), body);
  notifyTakeawayChange();
  return saved;
};
export const undoTakeaway = async (paperId: string, undoToken: string) => {
  const result = await post<{ status: 'withdrawn'; id: string }>(paperPath(paperId, '/takeaways/undo'), { undo_token: undoToken });
  notifyTakeawayChange();
  return result;
};
export const openOwnWords = (paperId: string, body: { paperRev: number; itemId: string } & L0Source) =>
  post<{ kind: 'own-words'; text: string; displayRef: string }>(paperPath(paperId, '/takeaways/open'), body);
export const confirmOwnWordsDisplay = (paperId: string, body: { paperRev: number; itemId: string; displayRef: string } & L0Source) =>
  post<{ recorded: true; displayRef: string }>(paperPath(paperId, '/takeaways/display'), body);
export const loadTakeawayReview = (paperId: string, attemptId: string, itemId: string, signal?: AbortSignal) =>
  getNoStore<TakeawayReview>(attemptPath(paperId, attemptId, `/takeaways/${enc(itemId)}`), signal);

export type HintExposureLevel = 'hint' | 'hint_l1' | 'hint_l2' | 'solution' | 'lateral_intuition';
export type LateralChannelWire = 'extreme_case' | 'geometric_picture' | 'life_analogy';
export type FaultPatternWire = {
  readonly id: string;
  readonly conceptId: string;
  readonly conceptTitle: string;
  readonly patternKey: string;
  readonly anchor: { readonly lureCue: string; readonly holdOldIntuition: string; readonly tenSecondCheck: string; readonly formatted: string };
  readonly genesis?: { readonly id: string; readonly title: string; readonly impasse: string; readonly oldModel: string; readonly breakthroughCounterexample: string };
  readonly competition: {
    readonly state: 'observed' | 'unknown';
    readonly loadStatus: 'unknown' | 'suppressed_low_load' | 'relapsed_under_load' | 'inhibited_under_load';
    readonly quietNotice: string;
    readonly neverProactiveProbe: true;
  };
  readonly quietMode: true;
};

export const bypassStuck = (
  paperId: string,
  body: { paperRev: number; itemId: string; attemptRef: { id: string; rev: number }; token: string; timeZone: string },
) => post<{ recorded: true; undo_token: string }>(paperPath(paperId, '/bypass'), body);

export const recordHintExposure = (
  paperId: string,
  body: {
    paperRev: number; itemId: string; level: HintExposureLevel; channel?: LateralChannelWire; companionPrompt?: true;
    phase?: 'opened' | 'displayed'; turnId?: string; displayRef?: string; deletionWatermark?: string;
    pressureTest?: { selectedSpan: string; draftBody: string; projectKind?: string };
  },
) => post<{
  recorded: true; id: string; itemId: string; paperRev: number; level: HintExposureLevel;
  phase?: 'opened' | 'displayed'; displayRef?: string; turnId?: string;
  order?: number; text?: string; counterexampleQuestion?: string;
}>(
  paperPath(paperId, '/help-exposure'), body,
);
export const loadFaultPatterns = (conceptId?: string, signal?: AbortSignal) =>
  getNoStore<{ readonly patterns: readonly FaultPatternWire[]; readonly quietMode: true }>(
    `/fault-patterns${conceptId ? `?conceptId=${enc(conceptId)}` : ''}`, signal,
  );
export const loadDualBacktrace = (paperId: string, questionId: string, signal?: AbortSignal, attemptId?: string) =>
  getNoStore<DualBacktraceResult>(
    paperPath(paperId, `/items/${enc(questionId)}/backtrace${attemptId ? `?attemptId=${enc(attemptId)}` : ''}`), signal,
  );
export const triggerNearMissVerify = (paperId: string, itemId: string, body: { requestId: string }) =>
  post<NearMissVerifyResult>(paperPath(paperId, `/items/${enc(itemId)}/near-miss-verify`), body);
export const isNotFound = (error: unknown): boolean => error instanceof ApiError && error.status === 404;
export const loadReviewActions = (paperId: string, attemptId: string, signal: AbortSignal) =>
  api<WorkbookReviewActions>(attemptPath(paperId, attemptId, '/review-actions'), { signal });
export const saveSelfEvaluation = (
  paperId: string, attemptId: string, itemId: string, verdict: SelfEvaluationVerdict, note: string,
) => post<SelfEvaluationView>(attemptPath(paperId, attemptId, '/self-evaluations'), {
  requestId: submissionId(), itemId, verdict, ...(note.trim() ? { note } : {}),
});
export const submitGradeAppeal = (paperId: string, attemptId: string, itemId: string, reason: string) =>
  post<AppealView>(attemptPath(paperId, attemptId, '/appeals'), { requestId: submissionId(), itemId, reason });
export const reevaluateGradeAppeal = (paperId: string, attemptId: string, itemId: string) =>
  post<AppealView>(attemptPath(paperId, attemptId, `/appeals/${enc(itemId)}/reevaluate`), { requestId: submissionId() });

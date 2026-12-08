import { api, ApiError, deletedSubmission, requestId, submissionId } from '../api.ts';
import type { ItemPacing } from '../workbook-pacing.ts';
import type {
  AppealView, AttachmentReceipt, AttachmentScope, CodePublicSampleResult, DualBacktraceResult, L0Source, NearMissVerifyResult,
  OwnWordsConceptWitness, PreSubmitPitfall, QuestionAttachmentsPayload, SelfEvaluationVerdict,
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

export function loadPaper(paperId: string, signal?: AbortSignal) {
  return getNoStore<WorkbookV2Detail>(paperPath(paperId), signal);
}

// Progress reporting requires XHR; fetch does not expose upload progress.
export function uploadAttachment(
  paperId: string,
  args: { file: File; itemId?: string; scope?: AttachmentScope; requestId?: string; signal?: AbortSignal },
  onProgress: (ratio: number) => void,
): Promise<AttachmentReceipt> {
  return new Promise((resolve, reject) => {
    if (args.signal?.aborted) {
      reject(new ApiError(0, '上传已取消。', 'aborted'));
      return;
    }
    const form = new FormData();
    form.append('file', args.file, args.file.name);
    if (args.itemId) form.append('itemId', args.itemId);
    if (args.scope) form.append('scope', args.scope);
    if (args.requestId) form.append('requestId', args.requestId);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api${paperPath(paperId, '/attachments')}`);
    xhr.responseType = 'json';
    const onAbortSignal = () => xhr.abort();
    args.signal?.addEventListener('abort', onAbortSignal, { once: true });
    const cleanup = () => args.signal?.removeEventListener('abort', onAbortSignal);

    xhr.upload.onprogress = event => {
      if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total);
    };
    xhr.onload = () => {
      cleanup();
      const body = xhr.response as Partial<AttachmentReceipt> & { error?: unknown; code?: unknown } | null;
      if ((xhr.status === 200 || xhr.status === 201) && body && typeof body.originalId === 'string' && typeof body.rev === 'number') {
        resolve({
          originalId: body.originalId,
          rev: body.rev,
          url: typeof body.url === 'string' ? body.url : '',
          mimeType: typeof body.mimeType === 'string' ? body.mimeType : args.file.type,
          scope: body.scope === 'once' ? 'once' : 'inherit',
        });
        return;
      }
      reject(new ApiError(
        xhr.status,
        typeof body?.error === 'string' ? body.error : undefined,
        typeof body?.code === 'string' ? body.code : undefined,
      ));
    };
    xhr.onerror = () => { cleanup(); reject(new ApiError(0, '网络异常，未能上传图片。')); };
    xhr.onabort = () => { cleanup(); reject(new ApiError(0, '上传已取消。', 'aborted')); };
    xhr.send(form);
  });
}

export type SubmitAttemptBody = {
  requestId: string;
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
};
export function submitAttempt(paperId: string, body: SubmitAttemptBody) {
  return post<WorkbookV2Detail>(paperPath(paperId, '/attempts'), body);
}
export function loadPreSubmitPitfalls(paperId: string, signal?: AbortSignal) {
  return getNoStore<readonly PreSubmitPitfall[]>(paperPath(paperId, '/pre-submit-pitfalls'), signal);
}
export function runCodePublicSample(paperId: string, itemId: string, body: { answer: string }) {
  return post<CodePublicSampleResult>(paperPath(paperId, `/items/${enc(itemId)}/code-sample-run`), body);
}

export function assessRubric(
  paperId: string,
  attemptId: string,
  body: {
    requestId: string;
    questionId: string;
    consent: 'send-question-answer-rubric';
    providerBaseUrl: string;
    route?: { providerId: string; model: string; protocol: string; baseUrl: string; reasoningEffort: string };
    publicSearchQuery?: string;
  },
) {
  return post<WorkbookV2Detail>(attemptPath(paperId, attemptId, '/assessments'), body);
}
export function markCorrected(paperId: string, attemptId: string, body: { requestId: string; attemptRev: number; itemId: string }) {
  return post<unknown>(attemptPath(paperId, attemptId, '/corrections'), body);
}

export function saveTakeaway(
  paperId: string,
  attemptId: string,
  body: { requestId: string; attemptRev: number; itemId: string; text: string; concept?: OwnWordsConceptWitness | string },
) {
  return post<{ id: string; rev: number; undo_token: string }>(attemptPath(paperId, attemptId, '/takeaways'), body);
}
export function undoTakeaway(paperId: string, undoToken: string) {
  return post<{ status: 'withdrawn'; id: string }>(paperPath(paperId, '/takeaways/undo'), { undo_token: undoToken });
}
export function openOwnWords(paperId: string, body: { paperRev: number; itemId: string } & L0Source) {
  return post<{ kind: 'own-words'; text: string; displayRef: string }>(paperPath(paperId, '/takeaways/open'), body);
}
export function confirmOwnWordsDisplay(paperId: string, body: { paperRev: number; itemId: string; displayRef: string } & L0Source) {
  return post<{ recorded: true; displayRef: string }>(paperPath(paperId, '/takeaways/display'), body);
}
export function loadTakeawayReview(paperId: string, attemptId: string, itemId: string, signal?: AbortSignal) {
  return getNoStore<TakeawayReview>(attemptPath(paperId, attemptId, `/takeaways/${enc(itemId)}`), signal);
}

export type HintExposureLevel = 'hint_l1' | 'hint_l2' | 'solution' | 'lateral_intuition';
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

export function recordHintExposure(paperId: string, body: { paperRev: number; itemId: string; level: HintExposureLevel; channel?: LateralChannelWire }) {
  return post<{ recorded: true; id: string; itemId: string; level: HintExposureLevel; order?: number }>(paperPath(paperId, '/help-exposure'), body);
}
export function loadFaultPatterns(conceptId?: string, signal?: AbortSignal) {
  return getNoStore<{ readonly patterns: readonly FaultPatternWire[]; readonly quietMode: true }>(
    `/fault-patterns${conceptId ? `?conceptId=${enc(conceptId)}` : ''}`,
    signal,
  );
}
export function loadDualBacktrace(paperId: string, questionId: string, signal?: AbortSignal, attemptId?: string) {
  return getNoStore<DualBacktraceResult>(
    paperPath(paperId, `/items/${enc(questionId)}/backtrace${attemptId ? `?attemptId=${enc(attemptId)}` : ''}`),
    signal,
  );
}
export function triggerNearMissVerify(paperId: string, itemId: string, body: { requestId: string }) {
  return post<NearMissVerifyResult>(paperPath(paperId, `/items/${enc(itemId)}/near-miss-verify`), body);
}
export function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}
export function loadReviewActions(paperId: string, attemptId: string, signal: AbortSignal) {
  return api<WorkbookReviewActions>(attemptPath(paperId, attemptId, '/review-actions'), { signal });
}
export function saveSelfEvaluation(paperId: string, attemptId: string, itemId: string, verdict: SelfEvaluationVerdict, note: string) {
  return post<SelfEvaluationView>(attemptPath(paperId, attemptId, '/self-evaluations'), {
    requestId: requestId(), itemId, verdict, ...(note.trim() ? { note } : {}),
  });
}
export function submitGradeAppeal(paperId: string, attemptId: string, itemId: string, reason: string) {
  return post<AppealView>(attemptPath(paperId, attemptId, '/appeals'), { requestId: requestId(), itemId, reason });
}
export function reevaluateGradeAppeal(paperId: string, attemptId: string, itemId: string) {
  return post<AppealView>(attemptPath(paperId, attemptId, `/appeals/${enc(itemId)}/reevaluate`), { requestId: requestId() });
}

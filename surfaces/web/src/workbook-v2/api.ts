// workbook-v2 API 适配层。JSON 走顶层 api()；附件为 multipart，单独 fetch（surfaces 不受 runtime 禁限）。
import { api, ApiError, deletedSubmission, requestId, submissionId } from '../api.ts';
import type {
  AppealView,
  AttachmentReceipt,
  AttachmentScope,
  DualBacktraceResult,
  L0Source,
  NearMissVerifyResult,
  OwnWordsConceptWitness,
  OwnWordsOpening,
  PreSubmitPitfall,
  PreSubmitRevisionPayload,
  QuestionAttachmentsPayload,
  ReviewAttachment,
  ReviewAttachmentsMap,
  SelfEvaluationVerdict,
  SelfEvaluationView,
  TakeawayReview,
  TakeawaySaveReceipt,
  TakeawayUndoReceipt,
  WorkbookReviewActions,
  WorkbookV2Detail,
} from './types.ts';

export { requestId, submissionId, deletedSubmission, ApiError };
export { authorIqdbQuestions, describeAuthoringError, describeAuthoringOrigin } from '../api.ts';
export type { AuthorQuestionsInput, AuthorQuestionsResponse, AuthoredQuestionSummary } from '../api.ts';

const enc = encodeURIComponent;

// ---------- 卷面 ----------
export function loadPaper(paperId: string, signal?: AbortSignal) {
  return api<WorkbookV2Detail>(`/papers/${enc(paperId)}`, { ...(signal ? { signal } : {}), cache: 'no-store' });
}

// ---------- 附件（域 1 定稿） ----------
// progress 需要 XHR 才能拿到 upload progress；fetch 无 upload 进度，用 XHR。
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
    xhr.open('POST', `/api/papers/${enc(paperId)}/attachments`);
    xhr.responseType = 'json';
    const onAbortSignal = () => xhr.abort();
    args.signal?.addEventListener('abort', onAbortSignal, { once: true });
    const cleanup = () => args.signal?.removeEventListener('abort', onAbortSignal);

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total);
    };
    xhr.onload = () => {
      cleanup();
      const body = xhr.response as unknown;
      if ((xhr.status === 201 || xhr.status === 200) && body && typeof body === 'object') {
        const receipt = body as Partial<AttachmentReceipt>;
        if (typeof receipt.originalId === 'string' && typeof receipt.rev === 'number') {
          resolve({
            originalId: receipt.originalId,
            rev: receipt.rev,
            url: typeof receipt.url === 'string' ? receipt.url : '',
            mimeType: typeof receipt.mimeType === 'string' ? receipt.mimeType : args.file.type,
            scope: receipt.scope === 'once' ? 'once' : 'inherit',
          });
          return;
        }
      }
      reject(toApiError(xhr.status, body));
    };
    xhr.onerror = () => {
      cleanup();
      reject(new ApiError(0, '网络异常，未能上传图片。'));
    };
    xhr.onabort = () => {
      cleanup();
      reject(new ApiError(0, '上传已取消。', 'aborted'));
    };
    xhr.send(form);
  });
}

function toApiError(status: number, body: unknown): ApiError {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  return new ApiError(
    status,
    typeof record?.error === 'string' ? record.error : undefined,
    typeof record?.code === 'string' ? record.code : undefined,
  );
}

// ---------- 交卷 ----------
export type SubmitAttemptBody = {
  requestId: string;
  answers: Record<string, string | null>;
  questionAttachments?: QuestionAttachmentsPayload;
  confidence?: Record<string, number>;
  paperRev?: number;
  preSubmitRevisions?: readonly PreSubmitRevisionPayload[];
  assessmentConsent?: 'send-question-answer-rubric' | string[];
};
export function submitAttempt(paperId: string, body: SubmitAttemptBody) {
  return api<WorkbookV2Detail>(`/papers/${enc(paperId)}/attempts`, { method: 'POST', body });
}

export function loadPreSubmitPitfalls(paperId: string, signal?: AbortSignal) {
  return api<readonly PreSubmitPitfall[]>(`/papers/${enc(paperId)}/pre-submit-pitfalls`, {
    ...(signal ? { signal } : {}),
    cache: 'no-store',
  });
}

// ---------- Rubric 批改 + 错题订正（契约见 runtime/classroom-workbook workbook.ts） ----------
export type AssessmentRoute = {
  providerId: string;
  model: string;
  protocol: string;
  baseUrl: string;
  reasoningEffort: string;
};

export function assessRubric(
  paperId: string,
  attemptId: string,
  body: {
    requestId: string;
    questionId: string;
    consent: 'send-question-answer-rubric';
    providerBaseUrl: string;
    route?: AssessmentRoute;
    publicSearchQuery?: string;
  },
) {
  return api<WorkbookV2Detail>(
    `/papers/${enc(paperId)}/attempts/${enc(attemptId)}/assessments`,
    { method: 'POST', body },
  );
}

export function markCorrected(
  paperId: string,
  attemptId: string,
  body: { requestId: string; attemptRev: number; itemId: string },
) {
  return api<unknown>(
    `/papers/${enc(paperId)}/attempts/${enc(attemptId)}/corrections`,
    { method: 'POST', body },
  );
}

// ---------- 能力 22 · 自留口诀 ----------
export function saveTakeaway(
  paperId: string,
  attemptId: string,
  body: { requestId: string; attemptRev: number; itemId: string; text: string; concept?: OwnWordsConceptWitness | string },
) {
  return api<TakeawaySaveReceipt>(
    `/papers/${enc(paperId)}/attempts/${enc(attemptId)}/takeaways`,
    { method: 'POST', body },
  );
}
export function undoTakeaway(paperId: string, undoToken: string) {
  return api<TakeawayUndoReceipt>(`/papers/${enc(paperId)}/takeaways/undo`, {
    method: 'POST',
    body: { undo_token: undoToken },
  });
}

// ---------- 能力 22 · 事前 L0 防剧透 ----------
export function openOwnWords(
  paperId: string,
  body: { paperRev: number; itemId: string } & L0Source,
) {
  return api<OwnWordsOpening>(`/papers/${enc(paperId)}/takeaways/open`, { method: 'POST', body });
}
export function confirmOwnWordsDisplay(
  paperId: string,
  body: { paperRev: number; itemId: string; displayRef: string } & L0Source,
) {
  return api<{ recorded: true; displayRef: string }>(
    `/papers/${enc(paperId)}/takeaways/display`,
    { method: 'POST', body },
  );
}

export type HintExposureLevel = 'hint_l1' | 'hint_l2' | 'solution' | 'lateral_intuition';
export type LateralChannelWire = 'extreme_case' | 'geometric_picture' | 'life_analogy';

export type FaultPatternAnchorWire = {
  readonly lureCue: string;
  readonly holdOldIntuition: string;
  readonly tenSecondCheck: string;
  readonly formatted: string;
};

export type FaultPatternGenesisWire = {
  readonly id: string;
  readonly title: string;
  readonly impasse: string;
  readonly oldModel: string;
  readonly breakthroughCounterexample: string;
};

export type FaultPatternWire = {
  readonly id: string;
  readonly conceptId: string;
  readonly conceptTitle: string;
  readonly patternKey: string;
  readonly anchor: FaultPatternAnchorWire;
  readonly genesis?: FaultPatternGenesisWire;
  readonly competition: {
    readonly state: 'observed' | 'unknown';
    readonly loadStatus: 'unknown' | 'suppressed_low_load' | 'relapsed_under_load' | 'inhibited_under_load';
    readonly quietNotice: string;
    readonly neverProactiveProbe: true;
  };
  readonly quietMode: true;
};

export function recordHintExposure(
  paperId: string,
  body: { paperRev: number; itemId: string; level: HintExposureLevel; channel?: LateralChannelWire },
) {
  return api<{ recorded: true; id: string; itemId: string; level: HintExposureLevel; order?: number }>(
    `/papers/${enc(paperId)}/help-exposure`,
    { method: 'POST', body },
  );
}

export function loadFaultPatterns(conceptId?: string, signal?: AbortSignal) {
  const query = conceptId ? `?conceptId=${enc(conceptId)}` : '';
  return api<{ readonly patterns: readonly FaultPatternWire[]; readonly quietMode: true }>(
    `/fault-patterns${query}`,
    { ...(signal ? { signal } : {}), cache: 'no-store' },
  );
}

// ---------- 交卷后口诀对照 ----------
export function loadTakeawayReview(paperId: string, attemptId: string, itemId: string, signal?: AbortSignal) {
  return api<TakeawayReview>(
    `/papers/${enc(paperId)}/attempts/${enc(attemptId)}/takeaways/${enc(itemId)}`,
    { ...(signal ? { signal } : {}), cache: 'no-store' },
  );
}

// ---------- Wave Feature-4 · 错题双通道回溯 & Wave C-1 无剧透微变式核验 ----------
export function loadDualBacktrace(paperId: string, questionId: string, signal?: AbortSignal, attemptId?: string) {
  const query = attemptId ? `?attemptId=${enc(attemptId)}` : '';
  return api<DualBacktraceResult>(
    `/papers/${enc(paperId)}/items/${enc(questionId)}/backtrace${query}`,
    { ...(signal ? { signal } : {}), cache: 'no-store' },
  );
}

export function triggerNearMissVerify(
  paperId: string,
  itemId: string,
  body: { requestId: string },
) {
  return api<NearMissVerifyResult>(
    `/papers/${enc(paperId)}/items/${enc(itemId)}/near-miss-verify`,
    { method: 'POST', body },
  );
}

// 复盘附件（由 attempt.questionAttachments 透传，单独类型守卫）
export function reviewAttachmentsOf(
  attempt: { questionAttachments?: ReviewAttachmentsMap } | null | undefined,
  itemId: string,
): readonly ReviewAttachment[] {
  const map = attempt?.questionAttachments;
  const list = map?.[itemId];
  return Array.isArray(list) ? list : [];
}

export function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

export type { CompanionCitation } from './types.ts';

function reviewPath(paperId: string, attemptId: string) {
  return `/papers/${enc(paperId)}/attempts/${enc(attemptId)}`;
}

export function loadReviewActions(paperId: string, attemptId: string, signal: AbortSignal) {
  return api<WorkbookReviewActions>(reviewPath(paperId, attemptId) + '/review-actions', { signal });
}

export function saveSelfEvaluation(paperId: string, attemptId: string, itemId: string, verdict: SelfEvaluationVerdict, note: string) {
  return api<SelfEvaluationView>(reviewPath(paperId, attemptId) + '/self-evaluations', {
    method: 'POST', body: { requestId: requestId(), itemId, verdict, ...(note.trim() ? { note } : {}) },
  });
}

export function submitGradeAppeal(paperId: string, attemptId: string, itemId: string, reason: string) {
  return api<AppealView>(reviewPath(paperId, attemptId) + '/appeals', {
    method: 'POST', body: { requestId: requestId(), itemId, reason },
  });
}

export function reevaluateGradeAppeal(paperId: string, attemptId: string, itemId: string) {
  return api<AppealView>(reviewPath(paperId, attemptId) + `/appeals/${enc(itemId)}/reevaluate`, {
    method: 'POST', body: { requestId: requestId() },
  });
}

import type { ArtifactVisualMode, ContextWitness } from '@mangekyo/contracts';
import { readSseFrames, SseParseError, type SseFrame } from '@mangekyo/kernel/sse-parser';
import { assessmentNote } from './learning-labels.ts';
import { mountQuery, type PartialMountPermissions } from './presentation/mount-coverage.ts';
import {
  bindDeletionWatermark, guardedPath, recordNewSubmission, synchronizeDeletion, verifyGenerationReceipt,
} from './deletion-watermark';

export type ProviderProtocol = 'openai' | 'anthropic';
export type ModelTaskKey =
  | 'companion' | 'preparation' | 'diagnostic' | 'assessment' | 'vision' | 'authoring' | 'onboarding' | 'background';
export interface ModelCapabilities {
  contextWindow: number; maxOutputTokens: number; autoCompactTokenLimit?: number;
  supportsVision: boolean; supportsReasoning: boolean; reasoningLevels?: string[];
  supportsTools: boolean; supportsPromptCaching?: boolean; inputModalities?: string[];
  source?: 'endpoint' | 'catalog' | 'manual';
  capabilitiesSource?: 'catalog' | 'configured' | 'inferred';
}
export interface DiscoveredModel { id: string; displayName: string; ownedBy?: string; capabilities: ModelCapabilities }
export interface DiscoverModelsResponse { models: DiscoveredModel[]; sourceUrl: string; protocol: ProviderProtocol }
export interface ProviderProfileSummary {
  localZeroCost?: boolean; accountRevision?: string; id: string; vendorId?: string | undefined; vendorName?: string | undefined;
  label: string; baseUrl: string; protocol: ProviderProtocol; model: string;
  reasoningEffort: string; capabilities?: ModelCapabilities | undefined; hasKey: boolean;
}
export interface McpServerSummary {
  id: string; label?: string; url: string; allowedTools: string[]; enabled: boolean; hasToken: boolean;
}
export interface Settings extends Pick<
  ProviderProfileSummary,
  'accountRevision' | 'baseUrl' | 'model' | 'protocol' | 'reasoningEffort' | 'capabilities' | 'hasKey' | 'localZeroCost'
> {
  routes?: Partial<Record<ModelTaskKey, string>>; routeEfforts?: Partial<Record<ModelTaskKey, string>>;
  activeProviderId: string; providers: ProviderProfileSummary[]; mcpServers: McpServerSummary[];
  hasExaKey: boolean; allowSearch: boolean; visualMode?: ArtifactVisualMode;
}
export type ProviderProfileInput =
  Partial<Omit<ProviderProfileSummary, 'hasKey' | 'accountRevision' | 'localZeroCost'>> & { apiKey?: string };
export type McpServerInput = Partial<Omit<McpServerSummary, 'hasToken'>> & { token?: string };
export type SettingsUpdate = Partial<
  Pick<Settings, 'routes' | 'routeEfforts' | 'activeProviderId' | 'allowSearch' | 'visualMode'> &
    Pick<ProviderProfileInput, 'baseUrl' | 'apiKey' | 'protocol' | 'model' | 'reasoningEffort'>
> & { providers?: ProviderProfileInput[]; mcpServers?: McpServerInput[]; exaApiKey?: string };
export type StudyAttachment = {
  id: string; title: string; text: string; mode: 'ask' | 'prepare';
  inquiry?: {
    scope: 'selection-only' | 'authorized'; start: number; materialRev: number; intakeRev?: number;
  };
  exploration?: true;
  selection?: { materialRev: number; intakeRev: number; once?: true };
};
export type RelationWrite =
  | { status: 'saved'; undo_token: string } | { status: 'proposed'; proposalId: string } | { status: 'withdrawn' | 'changed' };
export type PageWrite = RelationWrite | { status: 'reverted' };
export interface TurnCarePause {
  triggered?: boolean; active?: boolean; reason?: string; scope?: string; durationHours?: number; version?: string;
}
export interface TurnWorkspaceWitness extends ContextWitness {
  readonly materialId?: string;
  readonly writeBasis?: true; readonly jitBasis?: true; readonly title?: string; readonly kind?: string;
}
export type FeynmanTurnMetaWire = Readonly<{
  active: boolean;
  round: 1 | 2 | 3 | 4;
  phase: 'paraphrase' | 'counterexample' | 'boundary_repair' | 'independent_check';
  defensePassed: boolean;
  distilledLearnerQuote?: string;
  blocksSpoiler: true;
}>;
export interface Turn {
  /** Historical replies only. */
  hintRung?: 1 | 2 | 3;
  standingDirectiveDraft?: {
    draftId: string; text: string; expiresAtMs: number;
    match: { kind: 'concept_mistake' | 'paper_returned' | 'exam_approaching'; domain?: string; examDate?: string };
  };
  motif?: { learnerQuote: string };
  feynman?: FeynmanTurnMetaWire;
  workspaceBasis?: readonly TurnWorkspaceWitness[];
  backgroundUnderstanding?: { allowed: boolean; rev: number; accessEpoch: string };
  turnId?: string; artifacts?: unknown; trace?: string[];
  writes?: {
    id: string; rev: number; title: string; page?: PageWrite; relation?: RelationWrite;
    question?: PageWrite | { status: 'missing' };
    activity?:
      | { status: 'saved'; action: string; undo_token: string; level: 1 }
      | { status: 'proposed'; action: string; proposalId: string; level: 2 | 3 }
      | { status: 'changed' | 'withdrawn' };
    observation?: { status: 'saved'; text: string; undo_token: string } | { status: 'changed' } | { status: 'withdrawn' };
    memory?:
      | { status: 'saved'; action: 'remember' | 'correct' | 'forget'; undo_token: string }
      | { status: 'changed' } | { status: 'withdrawn' };
  }[];
  recall?: { title: string; lesson: string; items: { prompt: string; learnerAnswer?: string }[] };
  answer?: string; rationale: string; message: string; evidenceIds: string[];
  action: 'diagnostic_question' | 'transfer_question' | 'targeted_explanation' | 'clarifying_question' | 'companion_reply' | 'reply_unavailable';
  reads: { id: string; title: string; text: string; workspace?: boolean }[];
  model: string; reasoningEffort?: string; reportedModel?: string; carePause?: TurnCarePause;
}
export interface InteractionSummary {
  turnId: string; checkId: string; promptSummary: string;
  state: 'submitted' | 'skipped'; answers: readonly string[];
}
export interface Session extends PartialMountPermissions {
  interruptedReply?: string | null;
  failureKind?: 'length' | 'transport' | 'workspace' | 'model' | 'evidence' | 'unconfirmed' | 'failed';
  interactionReceipts?: readonly InteractionSummary[];
  currentObject?: import('./current-record').BoundObject; artifacts?: unknown; attachment?: StudyAttachment;
  id: string; caseId: string; turns: Turn[]; status: 'pending' | 'ready' | 'failed' | 'unknown';
  error?: string; pendingAnswer?: string; currentTurnId?: string | null;
}
export type SessionEvent = PartialMountPermissions & {
  prompt?: import('@mangekyo/contracts/presentation').InteractionPrompt;
  feynman?: FeynmanTurnMetaWire;
  authorizedMountIds?: string[];
  session: Pick<Session, 'id' | 'caseId' | 'status' | 'currentTurnId' | 'pendingAnswer' | 'failureKind' | 'interruptedReply'>;
  phase?: 'queued' | 'thinking' | 'reading' | 'checking' | 'replying'; message?: string;
};
export type SessionEventsOptions = Readonly<{ includeMounts?: boolean; watchMounts?: boolean }>;

export const isCarePauseTurn = (turn: Turn | undefined): boolean =>
  Boolean(turn?.carePause && (turn.carePause.triggered || turn.carePause.active));
export const sessionPath = (id: string) => `/sessions/${encodeURIComponent(id)}`;
export function sessionEvents(id: string, known: string[], options?: SessionEventsOptions) {
  const q = options?.watchMounts ? '?watchMounts=1' : options?.includeMounts ? '?includeMounts=1' : '';
  return new EventSource(mountQuery(`/api${sessionPath(id)}/events${q}`, known));
}

const AUTH_MSG = '当前操作需要确认访问权限。';
const TIMEOUT_MSG = '等待响应超时了，请稍后重试。';
const BUSY_MSG = '模型或服务暂时繁忙，可稍后重试或切换模型。';
const RATE_MSG = '模型请求有点频繁，请稍等片刻再试。';
const SLUG_LABELS: Readonly<Record<string, string>> = {
  model_unavailable: '请先在设置里连接一个可用的 AI 模型。',
  model_failed: '模型暂时未能完成回复，请稍后重试。', rate_limit_exceeded: RATE_MSG,
};
const HTTP_STATUS_MESSAGES: Readonly<Record<number, string>> = {
  401: AUTH_MSG, 403: AUTH_MSG, 404: '找不到对应的内容，可能已经被移动或删除。',
  408: TIMEOUT_MSG, 409: '内容刚刚有更新，请刷新后再试。', 413: '提交的内容或文件过大，请精简后再试。',
  415: '文件或请求格式暂不支持。', 422: '当前配置或输入无法直接处理，请核对后再试。',
  429: '请求有点频繁，请稍等片刻再试。', 502: BUSY_MSG, 503: BUSY_MSG, 504: TIMEOUT_MSG,
};
const NETWORK_MSG = '本机服务暂时连不上，草稿已保留，请确认学习服务已启动后再试。';
const INTERNAL_ADDRESS_RE = /host\.docker\.internal|127(?:\.\d{1,3}){3}|localhost(?::\d+)?|\[::1\]/i;
const NETWORK_CODE_RE = new RegExp([
  /UND_ERR_[A-Z_]+|ECONN[A-Z_]+|EAI_AGAIN|ENOTFOUND|EPIPE|ENETUNREACH|EHOSTUNREACH/.source,
  /socket hang up|fetch failed|Failed to fetch|Load failed|NetworkError/.source,
].join('|'), 'i');
const URL_RE = new RegExp([
  /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>）)，。；]+/.source,
  /\b(?:host\.docker\.internal|localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/[^\s"'<>）)，。；]*)?/.source,
].join('|'), 'gi');
const JSON_BLOB_RE = /\{(?:[^{}]|\{[^{}]*\})*\}|\[[^[\]]*\{[^{}]*\}[^[\]]*\]/g;
const transportGuidance = (raw: string): string | undefined =>
  /ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/i.test(raw) ? TIMEOUT_MSG
    : INTERNAL_ADDRESS_RE.test(raw) || NETWORK_CODE_RE.test(raw) ? NETWORK_MSG : undefined;
const SANITIZE_RULES: readonly [RegExp, string][] = [
  [/缺少适用评估或事前冻结的标定区间。?/g, '还没有足够的独立练习记录，做完几次独立练习后就能估算区间。'],
  [/knowledge-maintenance-call-v1|knowledge-maintenance-v1/gi, '知识库整理'],
  [/research-worker-v1|background-research-scout-v1/gi, '后台教研'],
  [/model_unavailable/gi, '请先在设置里连接模型'],
  [/(?:garden:)?[0-9A-HJKMNP-TV-Z]{26}/g, ''], [/\s*[（(]\s*HTTP\s+\d{3}\s*[）)]/gi, ''],
  [/(?:[：:]\s*)?\bHTTP\s+\d{3}\b/gi, ''], [JSON_BLOB_RE, ' '], [URL_RE, ' '],
  [/\b(?:UND_ERR_[A-Z_]+|ECONN[A-Z_]+|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE)\b/gi, ' '],
  [/[：:]\s*$/, ''], [/\s{2,}/g, ' '],
];
const CLIENT_ERROR_PATTERNS: readonly [RegExp, string][] = [
  [/AbortError/i, '请求已取消。'], [/QuotaExceededError/i, '浏览器本地存储空间不足，清理部分缓存后再试。'],
];
const UPSTREAM_ERROR_PATTERNS: readonly [RegExp, string][] = [
  [/rate_limit|429|too many requests/i, RATE_MSG], [/upstream|502|503|504|timeout|timed out/i, BUSY_MSG],
];

export const httpStatusMessage = (status: number): string =>
  HTTP_STATUS_MESSAGES[status] ?? (status >= 500 ? '服务遇到了一点小问题，请稍后重试。' : '请求未能完成，请稍后重试。');
const isUsableLearnerText = (text: string): boolean => Boolean(text)
  && !/^HTTP\s+\d{3}$/i.test(text) && !/^[a-z0-9]+(?:[-_.:][a-z0-9]+)+$/i.test(text) && !/^[\x00-\x7F]+$/.test(text);
const nonEmptyStr = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
/** 清理内部工程词、裸 ULID、裸 HTTP 状态码与内部 slug，不让工程黑话暴露给学习者。 */
export function sanitizeLearnerText(raw: string): string {
  const trimmed = raw.trim();
  return SLUG_LABELS[trimmed.toLowerCase()]
    ?? SANITIZE_RULES.reduce((acc, [re, rep]) => acc.replace(re, rep), trimmed).trim();
}
// 错误里可能带有旧版本的诊断信息。文件名、题目和引用原文不走这条规则。
function learnerErrorText(raw: string): string {
  const cleaned = sanitizeLearnerText(raw);
  if (/\b(?:schema|fact|json)\b/i.test(cleaned)) return '暂时读不到这份内容，请刷新后重试。';
  if (/评估方式与客观边界|量规|评估契约/.test(cleaned)) return '请检查题目和参考要点后再试。';
  return assessmentNote(cleaned).replace(/评分标准/g, '参考要点').replace(/记录缺口/g, '还缺少记录');
}
export class ApiError extends Error {
  constructor(readonly status: number, message?: string, readonly code?: string, readonly next?: string, readonly field?: string) {
    const raw = message?.trim() ?? '', normalized = transportGuidance(raw) ?? learnerErrorText(raw);
    super(isUsableLearnerText(normalized) ? normalized : httpStatusMessage(status));
  }
}
/** 全局统一学习者友好错误翻译器：替代裸 TypeError / HTTP 500 / ULID / 上游英文报错。 */
export function formatLearnerError(error: unknown, fallback = '操作暂时没有完成，请稍后重试。'): string {
  const apiError = error instanceof ApiError ? error : undefined;
  const messageOnly = apiError ? apiError.message
    : error instanceof Error ? (error.message ?? '').trim() : typeof error === 'string' ? error.trim() : '';
  const raw = error instanceof Error && !apiError ? `${error.name ? `${error.name}: ` : ''}${messageOnly}`.trim() : messageOnly;
  if (!raw) return apiError ? httpStatusMessage(apiError.status) : fallback;
  const hit = transportGuidance(raw) ?? CLIENT_ERROR_PATTERNS.find(([re]) => re.test(raw))?.[1]
    ?? UPSTREAM_ERROR_PATTERNS.find(([re]) => re.test(raw))?.[1];
  if (hit) return hit;
  const bareHttp = /^HTTP\s+(\d{3})$/i.exec(messageOnly);
  if (bareHttp) return httpStatusMessage(Number(bareHttp[1]));
  const cleaned = learnerErrorText(messageOnly);
  return isUsableLearnerText(cleaned) ? cleaned : apiError ? httpStatusMessage(apiError.status) : fallback;
}

export const AUTH_REQUIRED_EVENT = 'mangekyo:auth-required';
export const AUTH_RESTORED_EVENT = 'mangekyo:auth-restored';
let authRequiredState = false;
export const isAuthRequired = (): boolean => authRequiredState;
export function notifyAuthRequired(message?: string): void {
  authRequiredState = true;
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(AUTH_REQUIRED_EVENT, { detail: message ? { message } : {} }));
}
export async function createAuthSession(token: string): Promise<{ authenticated: boolean; required: boolean }> {
  const response = await apiFetch('/api/auth/session', {
    emitAuth: false,
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
  });
  if (!response.ok) throw await readApiError(response, '配对令牌不正确，请核对后重试。', false);
  authRequiredState = false;
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(AUTH_RESTORED_EVENT));
  return response.json() as Promise<{ authenticated: boolean; required: boolean }>;
}
export type ApiFetchOptions = RequestInit & { emitAuth?: boolean };

/** 统一底层 HTTP 传输入口：收口全部浏览器请求与 401 鉴权联动（保留原始 Response 供流式/二进制/自定义头使用）。 */
export async function apiFetch(input: string, options: ApiFetchOptions = {}): Promise<Response> {
  const { emitAuth = true, ...init } = options;
  const response = await fetch(input, init);
  if (emitAuth && response.status === 401) notifyAuthRequired();
  return response;
}

/** 浏览器上传进度由 XHR 的 upload.progress 事件提供。 */
export function apiUpload<T>(path: string, form: FormData, options: {
  signal?: AbortSignal | undefined;
  onProgress: (ratio: number) => void;
  readReceipt: (body: unknown, status: number) => T | undefined;
}): Promise<T> {
  const { signal, onProgress, readReceipt } = options;
  const cancelled = () => new ApiError(0, '上传已取消。', 'aborted');
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancelled());
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api${path}`);
    xhr.responseType = 'json';
    const abort = () => xhr.abort();
    const cleanup = () => signal?.removeEventListener('abort', abort);

    xhr.upload.onprogress = event => {
      if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total);
    };
    xhr.onload = () => {
      cleanup();
      try {
        const receipt = readReceipt(xhr.response, xhr.status);
        if (receipt !== undefined) {
          resolve(receipt);
          return;
        }
        const body = xhr.response as { error?: unknown; code?: unknown; next?: unknown; field?: unknown } | null;
        reject(new ApiError(
          xhr.status,
          typeof body?.error === 'string' ? body.error : undefined,
          nonEmptyStr(body?.code), nonEmptyStr(body?.next), nonEmptyStr(body?.field),
        ));
      } catch (error) {
        reject(error);
      }
    };
    xhr.onerror = () => {
      cleanup();
      reject(new ApiError(0, '网络异常，未能上传图片。'));
    };
    xhr.onabort = () => {
      cleanup();
      reject(cancelled());
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      xhr.send(form);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

export type ApiRequestOptions = { method?: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: object; signal?: AbortSignal; cache?: RequestCache };
const optSignal = (signal?: AbortSignal) => (signal ? { signal } : {});

async function readApiError(response: Response, fallbackMessage?: string, emitAuth = true): Promise<ApiError> {
  const failure = await response.json().catch(() => null);
  const error = new ApiError(
    response.status, nonEmptyStr(failure?.error) ?? fallbackMessage, nonEmptyStr(failure?.code), nonEmptyStr(failure?.next),
    nonEmptyStr(failure?.field),
  );
  if (emitAuth && response.status === 401) notifyAuthRequired(error.message);
  return error;
}

/** 统一 JSON 传输核心：处理删除水位校验、JSON 编解码与错误归一化。 */
export async function apiJson<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const { body, method, cache, signal } = options;
  let watermark: string | undefined;
  const bookmark = path === '/organizer/notes' && body && 'commute' in body;
  if (method === 'POST' && (guardedPath(path) || bookmark)) {
    if (!body || !('requestId' in body) || typeof body.requestId !== 'string') throw new Error('没能提交，请刷新后重试。');
    watermark = bindDeletionWatermark(body.requestId);
    if ('deletionWatermark' in body && body.deletionWatermark !== watermark) throw new Error('删除记录有更新，请核对后再提交。');
    const current = await synchronizeDeletion();
    if (path === '/memorize/encounter' && current !== watermark) {
      throw new ApiError(409, undefined, 'deletion_watermark_stale');
    }
    if (bookmark && current !== watermark) throw new Error('这期串讲已失效，请重新打开。');
  }
  const response = await apiFetch(`/api${path}`, {
    emitAuth: false,
    ...(method && { method }), ...(cache && { cache }), ...(signal && { signal }),
    ...(body && {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(watermark === undefined ? body : { ...body, deletionWatermark: watermark }),
    }),
  });
  if (watermark !== undefined) verifyGenerationReceipt(response, watermark);
  if (!response.ok) throw await readApiError(response);
  return response.json() as Promise<T>;
}

export const apiPost = <T>(path: string, body: object, options: Omit<ApiRequestOptions, 'method' | 'body'> = {}): Promise<T> =>
  apiJson<T>(path, { ...options, method: 'POST', body });
export const api = apiJson;

export type StepRepairRequest = {
  requestId: string; attemptRev: number; itemId: string; repairedStepIndex: number; revisedStepText: string;
};
export type StepRepairReceipt = {
  parentSubmissionId: string; parentSubmissionRev: number; correctionId: string; correctionVerdict: string;
  evidenceTrack: 'assisted_weak'; assistedAfterFeedback: true; independentStrongEvidence: false;
  repairedStepIndex: number; revisionText: string; firstDivergenceStep?: number; minimalQuestion?: string;
  stepVerdicts: readonly import('./workbook-v2/types.ts').StepVerdictWire[];
};
export const repairStep = (paperId: string, attemptId: string, body: StepRepairRequest) =>
  apiPost<StepRepairReceipt>(`/papers/${encodeURIComponent(paperId)}/attempts/${encodeURIComponent(attemptId)}/step-repairs`, body);

export function requestId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const parts = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  return `${parts.slice(0, 8)}-${parts.slice(8, 12)}-4${parts.slice(13, 16)}-8${parts.slice(17, 20)}-${parts.slice(20)}`;
}
export function remembered(key: string) {
  try { return localStorage.getItem(`mangekyo:${key}`); } catch { return null; }
}
export function remember(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(`mangekyo:${key}`);
    else localStorage.setItem(`mangekyo:${key}`, value);
  } catch { /* storage disabled */ }
}
export const submissionId = () => recordNewSubmission(requestId());
export const deletedSubmission = (error: unknown) =>
  error instanceof ApiError && (error.status === 410 || error.code === 'deletion_watermark_stale');

export type DurableJobStatus = 'running' | 'done' | 'failed' | 'cancelled';
export interface DurableJobError { code: string; message: string; status: number; next?: string; stage?: string }
export interface DurableJobStreamEvent { seq: number; event: string; data: unknown }
export interface DurableJobRecord<TResult = unknown> {
  id: string; kind: string; requestId: string; status: DurableJobStatus; stage: string | null;
  input: Record<string, unknown>; checkpoint: unknown; result: TResult | null; error: DurableJobError | null;
  createdAt: string; updatedAt: string; finishedAt: string | null; lastSeq: number;
}
type DurableJobOptions<TResult> = {
  signal?: AbortSignal; onJob?: (job: DurableJobRecord<TResult>) => void; onEvent?: (event: DurableJobStreamEvent) => void;
};

const TERMINAL_JOB_HTTP = new Set([400, 401, 403, 404]);
const abortError = () => new DOMException('Aborted', 'AbortError');
const isAbortLike = (error: unknown) =>
  (error instanceof DOMException && error.name === 'AbortError') || (error instanceof SseParseError && error.code === 'aborted');

function durableJobApiError(
  err: { status?: unknown; message?: unknown; code?: unknown; next?: unknown; stage?: unknown } | null | undefined,
  fallback = '后台任务执行失败，请重试。',
): ApiError & { stage?: string } {
  const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 502;
  const error = new ApiError(status, nonEmptyStr(err?.message) ?? fallback, nonEmptyStr(err?.code), nonEmptyStr(err?.next));
  const stage = nonEmptyStr(err?.stage);
  return stage ? Object.assign(error, { stage }) : error;
}

function settleTerminalJob<TResult>(
  job: DurableJobRecord<TResult>, onEvent?: (event: DurableJobStreamEvent) => void,
): { done: true; value: TResult } | { done: false } {
  if (job.status === 'done') {
    onEvent?.({ seq: job.lastSeq, event: 'done', data: job.result });
    return { done: true, value: job.result as TResult };
  }
  if (job.status !== 'failed' && job.status !== 'cancelled') return { done: false };
  const err = durableJobApiError(job.error, job.status === 'cancelled' ? '任务已取消。' : undefined);
  onEvent?.({
    seq: job.lastSeq, event: 'error',
    data: {
      message: err.message, code: err.code, status: err.status,
      ...(err.stage && { stage: err.stage }), ...(err.next && { next: err.next }),
    },
  });
  throw err;
}
export function waitForReconnect(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const doc = typeof document !== 'undefined' ? document : null;
    const win = typeof window !== 'undefined' ? window : null;
    const settle = (err?: unknown) => {
      globalThis.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      doc?.removeEventListener('visibilitychange', onVisible);
      win?.removeEventListener('online', onReady);
      if (err) reject(err); else resolve();
    };
    const onReady = () => settle();
    const onAbort = () => settle(abortError());
    const onVisible = () => { if (doc?.visibilityState === 'visible') settle(); };
    const timer = globalThis.setTimeout(onReady, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    doc?.addEventListener('visibilitychange', onVisible);
    win?.addEventListener('online', onReady);
  });
}
export async function listDurableJobs<TResult = unknown>(
  kind?: string, status?: DurableJobStatus, limit?: number, signal?: AbortSignal,
): Promise<DurableJobRecord<TResult>[]> {
  const entries = Object.entries({ kind, status, limit: limit === undefined ? undefined : String(limit) })
    .filter((entry): entry is [string, string] => Boolean(entry[1]));
  const q = new URLSearchParams(entries).toString();
  return (await apiJson<{ jobs: DurableJobRecord<TResult>[] }>(
    `/jobs${q ? `?${q}` : ''}`, { cache: 'no-store', ...optSignal(signal) },
  )).jobs;
}
export const startDurableJob = async <TResult = unknown>(
  kind: string, requestIdValue: string, input: Record<string, unknown>, signal?: AbortSignal,
): Promise<DurableJobRecord<TResult>> =>
  (await apiPost<{ job: DurableJobRecord<TResult> }>('/jobs', { kind, requestId: requestIdValue, input }, optSignal(signal))).job;
export const getDurableJob = async <TResult = unknown>(id: string, signal?: AbortSignal): Promise<DurableJobRecord<TResult>> =>
  (await apiJson<{ job: DurableJobRecord<TResult> }>(`/jobs/${encodeURIComponent(id)}`, { cache: 'no-store', ...optSignal(signal) })).job;
export const cancelDurableJob = async <TResult = unknown>(id: string): Promise<DurableJobRecord<TResult>> =>
  (await apiPost<{ job: DurableJobRecord<TResult> }>(`/jobs/${encodeURIComponent(id)}/cancel`, {})).job;
export async function subscribeDurableJobEvents<TResult = unknown>(
  jobId: string, onEvent?: (event: DurableJobStreamEvent) => void, signal?: AbortSignal, afterSeq = 0,
): Promise<TResult> {
  let lastSeq = Math.max(0, Math.trunc(afterSeq));
  let attempt = 0;
  for (;;) {
    if (signal?.aborted) throw abortError();
    let terminalError: (ApiError & { stage?: string }) | null = null;
    let finished: { value: TResult } | null = null;
    let receivedFrame = false;
    try {
      const response = await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}/events?after=${lastSeq}`, {
        emitAuth: false,
        headers: { Accept: 'text/event-stream', ...(lastSeq > 0 ? { 'Last-Event-ID': String(lastSeq) } : {}) },
        cache: 'no-store', ...optSignal(signal),
      });
      if (TERMINAL_JOB_HTTP.has(response.status)) throw await readApiError(response, `任务流不可用（HTTP ${response.status}）。`);
      if (response.ok && response.body) {
        await readSseFrames(response, (frame: SseFrame) => {
          const parsedSeq = frame.id ? Number(frame.id.trim()) : 0;
          const frameSeq = Number.isFinite(parsedSeq) && parsedSeq > 0 ? Math.trunc(parsedSeq) : 0;
          let payload: unknown;
          try { payload = JSON.parse(frame.data); } catch { return; }
          receivedFrame = true;
          if (frameSeq > 0) { if (frameSeq <= lastSeq) return; lastSeq = frameSeq; }
          onEvent?.({ seq: frameSeq, event: frame.event, data: payload });
          if (frame.event === 'done') { finished = { value: payload as TResult }; return true; }
          if (frame.event === 'error') {
            terminalError = durableJobApiError(payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null);
            return true;
          }
          return;
        }, { ...optSignal(signal), onActivity: () => { receivedFrame = true; } });
      }
    } catch (error) {
      if (signal?.aborted || isAbortLike(error)) throw abortError();
      if (error instanceof ApiError && TERMINAL_JOB_HTTP.has(error.status)) throw error;
    }
    if (terminalError) throw terminalError;
    if (finished) return (finished as { value: TResult }).value;
    if (signal?.aborted) throw abortError();
    let snapshot: DurableJobRecord<TResult> | undefined;
    try {
      snapshot = await getDurableJob<TResult>(jobId, signal);
    } catch (pollError) {
      if (signal?.aborted || isAbortLike(pollError)) throw abortError();
      if (pollError instanceof ApiError && ![502, 503, 504].includes(pollError.status)) throw pollError;
    }
    // A failed job can itself carry HTTP 502/503/504. Only retry transport failures.
    if (snapshot) {
      const settled = settleTerminalJob(snapshot, onEvent);
      if (settled.done) return settled.value;
    }
    if (receivedFrame) attempt = 0;
    if (++attempt > 15) throw new ApiError(0, '连接多次中断，任务仍在后台运行，请稍后刷新查看进度。', 'stream_reconnect_exhausted');
    await waitForReconnect(Math.min(8_000, Math.round(500 * Math.pow(1.5, attempt - 1))), signal);
  }
}
export async function runDurableJob<TResult = unknown>(
  kind: string, requestIdValue: string, input: Record<string, unknown>, options: DurableJobOptions<TResult> = {},
): Promise<TResult> {
  const job = await startDurableJob<TResult>(kind, requestIdValue, input, options.signal);
  return followDurableJob(job, options);
}
async function followDurableJob<TResult>(job: DurableJobRecord<TResult>, options: DurableJobOptions<TResult> = {}): Promise<TResult> {
  options.onJob?.(job);
  const settled = settleTerminalJob(job);
  return settled.done ? settled.value : subscribeDurableJobEvents<TResult>(job.id, options.onEvent, options.signal, 0);
}
async function runJobWithFallback<TResult>(
  kind: string, fallbackPath: string, reqId: string, jobInput: Record<string, unknown>,
  options?: DurableJobOptions<TResult>, fallbackBody: object = jobInput,
): Promise<TResult> {
  let job: DurableJobRecord<TResult>;
  try {
    job = await startDurableJob<TResult>(kind, reqId, jobInput, options?.signal);
  } catch (error) {
    if (!(error instanceof ApiError) || (error.status !== 404 && error.status !== 405)) throw error;
    const result = await apiPost<TResult | { job: DurableJobRecord<TResult> }>(fallbackPath, fallbackBody, optSignal(options?.signal));
    if (result && typeof result === 'object' && 'job' in result && result.job) {
      return followDurableJob(result.job as DurableJobRecord<TResult>, options);
    }
    return result as TResult;
  }
  return followDurableJob(job, options);
}

export interface GenerateTextbookInput {
  requestId: string; topic?: string; conceptId?: string; conceptIds?: readonly string[]; mode?: 'full' | 'cheatsheet';
}
export interface GenerateTextbookResponse {
  id: string; title: string; mode: 'full' | 'cheatsheet'; blockCount: number; href: string; basisCount: number;
}
export type QuestionAuthorFormat = 'auto' | 'text' | 'interactive';
export interface AuthorQuestionsInput {
  requestId: string; mode: 'concept_gap' | 'mistake_variant'; conceptId?: string; sourceQuestionId?: string;
  subject?: string; mistakeItemId?: string;
  attemptId?: string; topic?: string; count?: 1 | 2 | 3; issuePaper?: boolean; forceGenerate?: boolean; format?: QuestionAuthorFormat;
}
export interface AuthoredQuestionSummary {
  id: string; prompt: string; difficulty?: string; href: string; format?: 'text' | 'interactive';
  verificationStatus?: 'verified' | 'unverified_ai';
  verification?: { status: 'verified' | 'conflict' | 'unverified'; method: string; pythonChecked?: boolean; summary?: string };
}
export type SelectionPlanGapItem = Readonly<{
  kind: 'zero_question_concept' | 'all_exposed_need_variant' | 'error_stage_unaddressed' | 'budget_shortfall' | 'deriver_unavailable';
  target?: string; conceptId?: string; errorStage?: string; detail: string;
  suggestedAction?: 'author_concept_gap' | 'author_mistake_variant';
}>;
export type QuestionSelectionPlan = Readonly<{
  selected: readonly Readonly<{
    id: string; rev: number; title: string; prompt: string; estMin: number; infoGain: number | null;
    reasonCode: 'probe-unknown' | 'reduce-uncertainty' | 'semantic-fallback'; reasonLabel: string;
    uncertainty:
      Readonly<{ kind: 'unknown'; reason: string; needed: string }> | Readonly<{ kind: 'interval'; low: number; high: number }> | null;
    coveredConcepts: readonly string[]; matchReasons: readonly string[]; score: number; novelty: 'same' | 'isomorphic' | 'transfer';
  }>[];
  eliminated: readonly Readonly<{
    id: string; rev: number; title: string; reasonLabel: string; detail: string; estMin?: number; infoGain?: number | null;
    reasonCode: 'exposed_attempted' | 'exposed_posttest' | 'exposed_help' | 'variant_spoiled' | 'explicit_exclude'
      | 'over_budget' | 'low_info_gain' | 'unmapped_concepts' | 'duplicate_coverage';
  }>[];
  estimatedMinutes: number;
  coverageReport: readonly Readonly<{
    target: string; conceptId?: string; statusLabel: string; matchedQuestionIds: readonly string[];
    status: 'covered_high_gain' | 'covered_low_evidence' | 'uncovered_no_question' | 'uncovered_all_exposed';
  }>[];
  gaps: readonly SelectionPlanGapItem[];
  deriverStatus: Readonly<{ kind: 'ok'; methodVersion: string }> | Readonly<{ kind: 'unavailable'; reason: string }>;
  exposureLockCount: number;
}>;
export interface AuthorQuestionsResponse {
  questions: AuthoredQuestionSummary[]; paperId?: string; paperHref?: string;
  source?: 'variant_pool' | 'ai_authored'; selectionPlan?: QuestionSelectionPlan;
}
export interface AuthoringUiError {
  kind: 'model_unavailable' | 'no_basis' | 'model_failed' | 'failed'; message: string; actionHref?: string; actionLabel?: string;
}

export const generatePersonalTextbook = (
  input: GenerateTextbookInput, options?: Pick<DurableJobOptions<GenerateTextbookResponse>, 'signal' | 'onJob' | 'onEvent'>,
): Promise<GenerateTextbookResponse> =>
  runJobWithFallback('textbook_generate', '/textbooks/generate', input.requestId, input as unknown as Record<string, unknown>, options);
export type TextbookAssistAction = 'analogy' | 'interactive_lab';
export type TextbookAssistResponse = {
  id: string; rev: number; insertedBlockId: string;
  action: TextbookAssistAction; undo_token: string; page?: Record<string, unknown>;
};
export const assistPersonalTextbook = (
  pageId: string, input: { requestId: string; blockId: string; action: TextbookAssistAction; note?: string },
) => api<TextbookAssistResponse>(`/textbooks/${encodeURIComponent(pageId)}/assist`, { method: 'POST', body: input });
export type TextbookLinkedConcept = {
  readonly id: string; readonly title: string; readonly edgeId: string; readonly edgeRev: number;
  readonly blockId?: string; readonly summary?: string; readonly masteryState?: 'steady' | 'decaying' | 'fragile' | 'unknown';
};
export const linkTextbookConcept = (
  pageId: string, input: { requestId: string; conceptId?: string; title?: string; summary?: string; blockId?: string },
) => apiPost<{
  id: string; title: string; edgeId: string; edgeRev: number; blockId?: string; linkedConcepts: TextbookLinkedConcept[];
}>(`/textbooks/${encodeURIComponent(pageId)}/concepts`, input);
export const unlinkTextbookConcept = (pageId: string, edgeId: string) =>
  apiJson<{ status: 'unlinked'; edgeId: string; linkedConcepts: TextbookLinkedConcept[] }>(
    `/textbooks/${encodeURIComponent(pageId)}/concepts/${encodeURIComponent(edgeId)}`, { method: 'DELETE' },
  );
export function describeAuthoringOrigin(response: AuthorQuestionsResponse): string | null {
  if (response.source === 'variant_pool') return '已从题库选出你还没做过的同类题';
  const verified = response.questions.filter(q => q.verification?.status === 'verified');
  if (verified.length && verified.length < response.questions.length) return `${verified.length} 道题的两次解答一致`;
  return verified.length ? '答案已核对' : null;
}
export const authorIqdbQuestions = (
  input: AuthorQuestionsInput, options?: Pick<DurableJobOptions<AuthorQuestionsResponse>, 'signal' | 'onJob'>,
): Promise<AuthorQuestionsResponse> =>
  runJobWithFallback('iqdb_author', '/iqdb/author', input.requestId, input as unknown as Record<string, unknown>, options);
export function describeAuthoringError(error: unknown): AuthoringUiError {
  if (!(error instanceof ApiError)) return { kind: 'failed', message: formatLearnerError(error, '生成暂时失败，请检查网络后重试。') };
  if (error.status === 503 || error.code === 'model_unavailable') return {
    kind: 'model_unavailable', message: '暂时没有可用的 AI 模型，请检查模型设置。',
    actionHref: '/me?section=models', actionLabel: '查看模型设置',
  };
  if (error.status === 404) return {
    kind: 'no_basis', actionHref: '/intake', actionLabel: '去交入资料',
    message: formatLearnerError(error, '当前还没有足够的学习资料或练习记录作为依据，请先交入资料或完成至少一次练习。'),
  };
  if (error.status === 502 || error.code === 'model_failed') {
    return { kind: 'model_failed', message: formatLearnerError(error, 'AI 生成暂时失败，请稍后重试。') };
  }
  return { kind: 'failed', message: formatLearnerError(error, '生成暂时失败，请稍后重试。') };
}

export type ReadingAidAddress = { sourceId: string; rev: number; blockId: string };
export type ReadingMicroPatch = {
  blockId: string; prereqId: string; label: string; definition: string; boundary?: string; href?: string;
};
export type AmbientBacklink = {
  ref: string; ageDays: number; relationLabel: string; excerpt: string;
};
export type ReadingAidLinks = {
  ambientBacklinks?: readonly AmbientBacklink[];
  hasPreReadingQuiz?: false;
  neverWritesMastery?: true;
  prereqMicroPatches?: readonly ReadingMicroPatch[];
  masteredBridge?: import('./textbook/MasteredBridgeStrip').MasteredBridgeData | null;
  comparison: readonly [string, string] | null;
  prerequisites: readonly { prereqId: string; label: string; ref: string }[];
};
export type ReadingAidSelection = { mode: 'comparison' | 'prerequisite' | 'ambient'; refs: readonly string[] };
type ReadingAidPassage = { ref: string; title: string; href: string; rev: number; latestRev: number; quote: string };
export type ReadingAidDetails = {
  ambientBacklinks?: readonly AmbientBacklink[];
  ambientPassage?: ReadingAidPassage;
  comparison: {
    kind: 'material_conflict' | 'scope_difference'; passages: readonly [ReadingAidPassage, ReadingAidPassage];
    conditions: readonly [string, string]; action: string;
  } | null;
  prerequisites: readonly {
    prereqId: string; label: string; status: 'weak' | 'shaky';
    explanation: ReadingAidPassage; evidence: { id: string; rev: number; itemId: string; href?: string };
  }[];
};
export function readReadingAids(address: ReadingAidAddress, signal: AbortSignal): Promise<ReadingAidLinks>;
export function readReadingAids(
  address: ReadingAidAddress, signal: AbortSignal, selection: ReadingAidSelection,
): Promise<ReadingAidDetails>;
export function readReadingAids({ sourceId, rev, blockId }: ReadingAidAddress, signal: AbortSignal, selection?: ReadingAidSelection) {
  const params = new URLSearchParams({ sourceId, rev: String(rev), blockId });
  if (selection) {
    params.set('mode', selection.mode);
    for (const ref of selection.refs) params.append('ref', ref);
  }
  return apiJson<ReadingAidLinks | ReadingAidDetails>(`/bus/reading-aids?${params}`, { signal, cache: 'no-store' });
}

export interface OnboardingStatus {
  subjects?: string[];
  needsOnboarding?: boolean; completed: boolean; hasGoal: boolean; hasDisciplines: boolean; hasConcepts: boolean;
  hasQuestions: boolean; hasMemory: boolean; hasModel: boolean; currentDate: string; timeZone: string;
  goalText: string; disciplineCount: number; conceptCount: number; questionCount: number; upcomingExamCount: number;
}
export interface OnboardingRunResult {
  applied: {
    goalId: string; disciplineCount: number; conceptCount: number; questionCount: number;
    subjects?: string[]; awaitingQuestions?: string[];
  };
  undoToken: string; expiresAtMs: number; honestyNote: string; links: { today: string; graph: string; bank: string };
}
export interface OnboardingInterviewMessage {
  role: 'user' | 'assistant';
  content: string;
}
export interface OnboardingInterviewExam {
  title: string;
  date: string;
  subjects: string[];
}
export interface OnboardingInterviewDraft {
  profileSummary: string;
  goalText: string;
  campaign: 'steady' | 'sprint' | 'recovery';
  dailyMinutes: number;
  subjects: string[];
  exams: OnboardingInterviewExam[];
  restWeekdays: number[];
  honestyNote: string;
}
export interface OnboardingInterviewResponse {
  ready: boolean;
  reply: string;
  suggestions: string[];
  draft?: OnboardingInterviewDraft;
}
export interface OnboardingInterviewRequest {
  requestId?: string;
  messages: OnboardingInterviewMessage[];
  timeZone?: string;
  currentDraft?: OnboardingInterviewDraft;
}
export async function runOnboardingInterviewStream(
  input: OnboardingInterviewRequest,
  options: {
    signal?: AbortSignal;
    onStage?: (stage: { stage: string; label: string }) => void;
    onDelta?: (delta: string) => void;
  } = {},
): Promise<OnboardingInterviewResponse> {
  const response = await apiFetch('/api/onboarding/interview', {
    emitAuth: false,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(input),
    ...optSignal(options.signal),
  });
  if (!response.ok) throw await readApiError(response, '教研团暂时没能回复，可以稍后重试。');
  if (response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
    return response.json() as Promise<OnboardingInterviewResponse>;
  }
  let finalResult: OnboardingInterviewResponse | undefined;
  let streamError: ApiError | undefined;
  await readSseFrames(response, (frame: SseFrame) => {
    let payload: unknown;
    try { payload = JSON.parse(frame.data); } catch { return; }
    if (!payload || typeof payload !== 'object') return;
    const obj = payload as Record<string, unknown>;
    if (frame.event === 'stage' && typeof obj.label === 'string') {
      options.onStage?.({ stage: typeof obj.stage === 'string' ? obj.stage : 'working', label: obj.label });
      return;
    }
    if (frame.event === 'delta' && typeof obj.delta === 'string') {
      options.onDelta?.(obj.delta);
      return;
    }
    if (frame.event === 'result') {
      finalResult = payload as OnboardingInterviewResponse;
      return true;
    }
    if (frame.event === 'error') {
      const status = typeof obj.status === 'number' && obj.status >= 400 && obj.status < 600 ? obj.status : 502;
      streamError = new ApiError(
        status,
        nonEmptyStr(obj.error) ?? '教研团暂时没能回复，可以再试一次。',
        nonEmptyStr(obj.code),
        nonEmptyStr(obj.next),
      );
      return true;
    }
    return;
  }, optSignal(options.signal));
  if (streamError) throw streamError;
  if (finalResult) return finalResult;
  throw new ApiError(502, '建档对话连接中断，请再试一次。', 'model_failed');
}
export type OrchestratorSessionStatus = 'active' | 'idle' | 'rotated' | 'paused';
export type OrchestratorRotationReason =
  | 'wake_cap'
  | 'age_expired'
  | 'idle_expired'
  | 'context_ceiling'
  | 'auth_changed'
  | 'care_pause'
  | 'goal_or_directive_changed'
  | 'model_changed';
export interface OrchestratorSessionHypothesis {
  id: string;
  text: string;
  bornGen: number;
  remainingGens: number;
}
export interface OrchestratorSessionRotation {
  fromGen: number;
  toGen: number;
  reason: OrchestratorRotationReason;
  atMs: number;
  hardReset: boolean;
}
export interface OrchestratorSessionSnapshot {
  generation: number;
  status: OrchestratorSessionStatus;
  wakeCount: number;
  maxWakes: number;
  startedAtMs: number;
  lastWakeAtMs: number;
  maxAgeMs: number;
  idleTtlMs: number;
  contextPercent: number;
  contextCeilingPercent: number;
  activeHypotheses: readonly OrchestratorSessionHypothesis[];
  openThreads: readonly string[];
  recentRotations: readonly OrchestratorSessionRotation[];
}

export interface ResearchMaintenanceRunResponse {
  ran: boolean; reason: string; rationale?: string; proposedEdges: number; prepNoteId?: string | null;
}
export const undoOnboarding = (undoToken: string) =>
  apiPost<{ ok: true; status: 'undone'; revertedCount: number }>('/onboarding/undo', { undoToken });
export function runResearchMaintenance(
  signal?: AbortSignal, mode: boolean | 'retryBootstrap' = false,
): Promise<ResearchMaintenanceRunResponse> {
  const reqId = requestId();
  const retry = mode === 'retryBootstrap' ? { retryBootstrap: true } : {};
  return runJobWithFallback(
    'research_maintenance', mode === true ? '/research/maintenance/run?automatic=1' : '/research/maintenance/run',
    reqId, { force: !mode, ...retry }, optSignal(signal), { requestId: reqId, ...retry },
  );
}

export type RecordFlowMasteryLevel = 'unknown' | 'fragile' | 'developing' | 'solid';
export type RecordFlowProvenance = Readonly<{
  id: string; rev?: number; kind: string; title: string; relation: string; originBadge: string; excerpt?: string; href: string | null;
}>;
export interface RecordFlowView {
  identity: { id: string; rev: number; kind: string; title: string; subject?: string; updatedAt: string | null; author: string };
  mastery: { level: RecordFlowMasteryLevel; score: number | null; retrievability: number | null; evidenceCount: number };
  misconceptions: readonly {
    id: string; summary: string; errorStage?: string; status: string; supportCount: number; contradictCount: number; evidenceHref?: string;
  }[];
  attempts: readonly {
    paperId: string; paperTitle: string; attemptId: string; itemId: string; verdict: string;
    errorStage?: string; scoreText?: string; occurredAt: string | null; href: string;
  }[];
  discussions: readonly { sessionId: string; turnId: string; title: string; excerpt: string; occurredAt: string | null; href: string }[];
  graphNeighbors: readonly { id: string; title: string; kind: string; relation: string; direction: 'in' | 'out'; href: string }[];
  nextActions: readonly { kind: 'practice' | 'review_mistake' | 'ask_companion' | 'open_graph'; label: string; href: string }[];
  readonly provenance?: readonly RecordFlowProvenance[]; readonly derived?: readonly RecordFlowProvenance[];
}
export const workspaceRecordFlow = (id: string, signal?: AbortSignal) =>
  apiJson<RecordFlowView>(`/workspace/records/${encodeURIComponent(id)}/flow`, optSignal(signal));

export type GraphQuickPaperResponse =
  | { kind: 'paper'; paperId: string; title: string; questionCount: number; reason?: string; href: string }
  | { kind: 'empty'; suggestedAction?: string; reason?: string };
export function issueGraphQuickPaper(
  nodeId: string,
  idOrOptions: string | { readonly requestId?: string; readonly count?: number; readonly durationMinutes?: number } = requestId(),
) {
  const opts = typeof idOrOptions === 'string' ? { requestId: idOrOptions } : idOrOptions;
  return apiPost<GraphQuickPaperResponse>(`/knowledge/graph/${encodeURIComponent(nodeId)}/quick-paper`, {
    requestId: opts.requestId ?? requestId(),
    ...(opts.count !== undefined ? { count: opts.count } : {}),
    ...(opts.durationMinutes !== undefined ? { durationMinutes: opts.durationMinutes } : {}),
  });
}

export type GoalLifecycleStatus = 'active' | 'paused' | 'completed' | 'exited';
export interface TodayGoalSnapshot { id: string; rev: number; text: string | null; status: GoalLifecycleStatus }
export const updateTodayGoalStatus = (input: { id: string; expectedRev: number; status: GoalLifecycleStatus; requestId?: string }) =>
  apiPost<{ id: string; rev: number }>('/today/goal', { ...input, requestId: input.requestId ?? requestId() });

export async function downloadLearnerArchive(): Promise<{
  filename: string; factCount: number; derivationCount: number; deletionWatermark: string;
}> {
  const response = await apiFetch('/api/data/export', { cache: 'no-store', emitAuth: false });
  if (!response.ok) throw await readApiError(response, '导出失败，请稍后重试。');
  const text = await response.text();
  const parsed = JSON.parse(text) as {
    exportedAt?: string; deletionWatermark?: string; summary?: { factCount?: number; derivationCount?: number };
  };
  const day = typeof parsed.exportedAt === 'string' ? parsed.exportedAt.slice(0, 10) : new Date().toISOString().slice(0, 10);
  const filename = `mangekyo-export-${day}.json`;
  downloadText(text, filename, 'application/json;charset=utf-8');
  return {
    filename, factCount: parsed.summary?.factCount ?? 0,
    derivationCount: parsed.summary?.derivationCount ?? 0, deletionWatermark: parsed.deletionWatermark ?? '0',
  };
}

function downloadText(text: string, filename: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = Object.assign(document.createElement('a'), { href: url, download: filename });
  try {
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(url);
  }
}

export async function exportStudyFolio(
  dismissedIds: readonly string[],
  mode: 'download' | 'print',
  options?: { includePersonalTakeaways?: boolean },
) {
  const query = new URLSearchParams({ format: 'folio' });
  for (const id of dismissedIds.slice(0, 100)) query.append('dismissedAnthologyId', id);
  if (options?.includePersonalTakeaways) query.set('includePersonalTakeaways', '1');
  const response = await apiFetch(`/api/export?${query}`, { cache: 'no-store' });
  if (!response.ok) throw await readApiError(response, '手账导出失败，请稍后重试。');
  if (!response.headers.get('Content-Type')?.startsWith('text/markdown')) throw new Error('手账格式不正确。');
  const encoded = response.headers.get('Content-Disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const suggested = encoded && decodeURIComponent(encoded);
  const filename = suggested && /^学习手账(?:-[\d至-]+)?\.md$/.test(suggested) ? suggested : '学习手账.md';
  const markdown = await response.text();
  if (mode === 'download') downloadText(markdown, filename, 'text/markdown;charset=utf-8');
  return { filename, markdown };
}

import { mountQuery, type PartialMountPermissions } from './presentation/mount-coverage.ts';
import { bindDeletionWatermark, guardedPath, recordNewSubmission, synchronizeDeletion, verifyGenerationReceipt } from './deletion-watermark';
export interface TeachingCase {
  id: string;
  title: string;
  description: string;
  question: string;
  initialAnswer: string;
}

export type ProviderProtocol = "openai" | "anthropic";

export interface ModelCapabilities {
  contextWindow: number;
  maxOutputTokens: number;
  autoCompactTokenLimit?: number;
  supportsVision: boolean;
  supportsReasoning: boolean;
  reasoningLevels?: string[];
  supportsTools: boolean;
  supportsPromptCaching?: boolean;
  inputModalities?: string[];
  source?: 'endpoint' | 'catalog' | 'manual';
}

export interface DiscoveredModel {
  id: string;
  displayName: string;
  ownedBy?: string;
  capabilities: ModelCapabilities;
}

export interface DiscoverModelsResponse {
  models: DiscoveredModel[];
  sourceUrl: string;
  protocol: ProviderProtocol;
}

export interface ProviderProfileSummary {
  accountRevision?: string;
  id: string;
  vendorId?: string | undefined;
  vendorName?: string | undefined;
  label: string;
  baseUrl: string;
  protocol: ProviderProtocol;
  model: string;
  reasoningEffort: string;
  capabilities?: ModelCapabilities | undefined;
  hasKey: boolean;
}

export interface McpServerSummary {
  id: string;
  label?: string;
  url: string;
  allowedTools: string[];
  enabled: boolean;
  hasToken: boolean;
}

export type ModelTaskKey =
  | 'companion'
  | 'preparation'
  | 'diagnostic'
  | 'assessment'
  | 'vision'
  | 'authoring'
  | 'onboarding'
  | 'background';

export interface Settings {
  accountRevision?: string;
  routes?: Partial<Record<ModelTaskKey, string>>;
  routeEfforts?: Partial<Record<ModelTaskKey, string>>;
  baseUrl: string;
  model: string;
  protocol: ProviderProtocol;
  reasoningEffort: string;
  capabilities?: ModelCapabilities | undefined;
  activeProviderId: string;
  providers: ProviderProfileSummary[];
  mcpServers: McpServerSummary[];
  hasKey: boolean;
  hasExaKey: boolean;
  allowSearch: boolean;
}

export interface ProviderProfileInput {
  id?: string;
  vendorId?: string | undefined;
  vendorName?: string | undefined;
  label?: string;
  baseUrl?: string;
  protocol?: ProviderProtocol;
  model?: string;
  reasoningEffort?: string;
  apiKey?: string;
  capabilities?: ModelCapabilities | undefined;
}

export interface McpServerInput {
  id?: string;
  label?: string;
  url?: string;
  token?: string;
  allowedTools?: string[];
  enabled?: boolean;
}

export interface SettingsUpdate {
  routes?: Settings["routes"];
  routeEfforts?: Settings["routeEfforts"];
  activeProviderId?: string;
  providers?: ProviderProfileInput[];
  mcpServers?: McpServerInput[];
  exaApiKey?: string;
  allowSearch?: boolean;
  baseUrl?: string;
  apiKey?: string;
  protocol?: ProviderProtocol;
  model?: string;
  reasoningEffort?: string;
}

export type StudyAttachment = { id: string; title: string; text: string; mode: 'ask' | 'prepare' };
export type PageWrite =
  | {status: 'saved'; undo_token: string}
  | {status: 'proposed'; proposalId: string}
  | {status: 'withdrawn' | 'reverted' | 'changed'};

export type RelationWrite =
  | {status: 'saved'; undo_token: string}
  | {status: 'proposed'; proposalId: string}
  | {status: 'withdrawn' | 'changed'};

export interface TurnCarePause {
  triggered?: boolean;
  active?: boolean;
  reason?: string;
  scope?: string;
  durationHours?: number;
  version?: string;
}

export interface Turn {
  workspaceBasis?: readonly TurnWorkspaceWitness[];
  backgroundUnderstanding?: {allowed: boolean; rev: number; accessEpoch: string};
  turnId?: string;
  artifacts?: unknown;
  trace?: string[];
  writes?: {id: string; rev: number; title: string; page?: PageWrite; relation?: RelationWrite; observation?:
    {status: 'saved'; text: string; undo_token: string} | {status: 'changed'} | {status: 'withdrawn'};
    memory?: {status: 'saved'; action: 'remember' | 'correct' | 'forget'; undo_token: string} |
      {status: 'changed'} | {status: 'withdrawn'}}[];
  recall?: { title: string; lesson: string; items: import('./recall-cards').RecallItem[] };
  answer?: string;
  action: "diagnostic_question" | "transfer_question" | "targeted_explanation" | "clarifying_question" | "companion_reply";
  rationale: string;
  message: string;
  reads: { id: string; title: string; text: string; workspace?: boolean }[];
  evidenceIds: string[];
  model: string;
  reasoningEffort?: string;
  reportedModel?: string;
  carePause?: TurnCarePause;
}

export function isCarePauseTurn(turn: Turn | undefined): boolean {
  return Boolean(turn?.carePause && (turn.carePause.triggered || turn.carePause.active));
}

export interface TurnWorkspaceWitness {
  readonly id: string;
  readonly rev: number;
  readonly epoch: string;
  readonly type: string;
  readonly mode?: 'pinned' | 'following';
  readonly writeBasis?: true;
  readonly jitBasis?: true;
  readonly title?: string;
  readonly kind?: string;
}

export interface Session extends PartialMountPermissions {
  currentObject?: import("./current-record").BoundObject;
  artifacts?: unknown;
  attachment?: StudyAttachment;
  id: string;
  caseId: string;
  turns: Turn[];
  status: "pending" | "ready" | "failed" | "unknown";
  error?: string;
  pendingAnswer?: string;
  currentTurnId?: string | null;
}

export type SessionEvent = PartialMountPermissions & {
  authorizedMountIds?: string[];
  session: Pick<Session, "id" | "caseId" | "status" | "currentTurnId" | "pendingAnswer">;
  phase?: "queued" | "thinking" | "reading" | "checking" | "replying";
  message?: string;
};

export function sessionEvents(id: string, known: string[]) {
  return new EventSource(mountQuery(`/api${sessionPath(id)}/events`, known));
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message = `HTTP ${status}`,
    readonly code?: string,
    readonly next?: string,
  ) {
    super(message);
  }
}

export type DurableJobStatus = 'running' | 'done' | 'failed' | 'cancelled';

export interface DurableJobError {
  code: string;
  message: string;
  status: number;
  next?: string;
  stage?: string;
}

export interface DurableJobRecord<TResult = unknown> {
  id: string;
  kind: string;
  requestId: string;
  status: DurableJobStatus;
  stage: string | null;
  input: Record<string, unknown>;
  checkpoint: unknown;
  result: TResult | null;
  error: DurableJobError | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  lastSeq: number;
}

export interface DurableJobStreamEvent {
  seq: number;
  event: string;
  data: unknown;
}

function durableJobApiError(err: { status?: unknown; message?: unknown; code?: unknown; next?: unknown; stage?: unknown } | null | undefined, fallbackMessage = '后台任务执行失败，请重试。'): ApiError & { stage?: string } {
  const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 502;
  const message = typeof err?.message === 'string' && err.message ? err.message : fallbackMessage;
  const code = typeof err?.code === 'string' && err.code ? err.code : undefined;
  const next = typeof err?.next === 'string' && err.next ? err.next : undefined;
  const stage = typeof err?.stage === 'string' && err.stage ? err.stage : undefined;
  const error = new ApiError(status, message, code, next) as ApiError & { stage?: string };
  if (stage) error.stage = stage;
  return error;
}

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

function isAbortLike(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function waitForReconnect(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
      if (typeof window !== 'undefined') window.removeEventListener('online', onOnline);
    };
    const finish = () => { cleanup(); resolve(); };
    const onAbort = () => { cleanup(); reject(abortError()); };
    const onVisible = () => { if (document.visibilityState === 'visible') finish(); };
    const onOnline = () => { finish(); };
    const timer = window.setTimeout(finish, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
    if (typeof window !== 'undefined') window.addEventListener('online', onOnline);
  });
}

export async function listDurableJobs<TResult = unknown>(
  kind?: string,
  status?: DurableJobStatus,
  limit?: number,
  signal?: AbortSignal,
): Promise<DurableJobRecord<TResult>[]> {
  const params = new URLSearchParams();
  if (kind) params.set('kind', kind);
  if (status) params.set('status', status);
  if (limit !== undefined) params.set('limit', String(limit));
  const query = params.toString();
  const res = await api<{ jobs: DurableJobRecord<TResult>[] }>(`/jobs${query ? `?${query}` : ''}`, {
    cache: 'no-store',
    ...(signal ? { signal } : {}),
  });
  return res.jobs;
}

export async function startDurableJob<TResult = unknown>(
  kind: string,
  requestIdValue: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<DurableJobRecord<TResult>> {
  const res = await api<{ job: DurableJobRecord<TResult> }>('/jobs', {
    method: 'POST',
    body: { kind, requestId: requestIdValue, input },
    ...(signal ? { signal } : {}),
  });
  return res.job;
}

export async function getDurableJob<TResult = unknown>(
  id: string,
  signal?: AbortSignal,
): Promise<DurableJobRecord<TResult>> {
  const res = await api<{ job: DurableJobRecord<TResult> }>(`/jobs/${encodeURIComponent(id)}`, {
    cache: 'no-store',
    ...(signal ? { signal } : {}),
  });
  return res.job;
}

export async function cancelDurableJob<TResult = unknown>(
  id: string,
): Promise<DurableJobRecord<TResult>> {
  const res = await api<{ job: DurableJobRecord<TResult> }>(`/jobs/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    body: {},
  });
  return res.job;
}

export async function subscribeDurableJobEvents<TResult = unknown>(
  jobId: string,
  onEvent?: (event: DurableJobStreamEvent) => void,
  signal?: AbortSignal,
  afterSeq = 0,
): Promise<TResult> {
  const MAX_RETRIES = 15;
  let lastSeq = Math.max(0, Math.trunc(afterSeq));
  let attempt = 0;

  for (;;) {
    if (signal?.aborted) throw abortError();
    const state: {
      terminalError: (ApiError & { stage?: string }) | null;
      finished: { value: TResult } | null;
      receivedFrame: boolean;
    } = { terminalError: null, finished: null, receivedFrame: false };

    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/events?after=${lastSeq}`, {
        headers: { Accept: 'text/event-stream' },
        cache: 'no-store',
        ...(signal ? { signal } : {}),
      });

      if (response.status === 400 || response.status === 401 || response.status === 403 || response.status === 404) {
        const failure = await response.json().catch(() => null);
        throw new ApiError(
          response.status,
          typeof failure?.error === 'string' ? failure.error : `任务流不可用（HTTP ${response.status}）。`,
          typeof failure?.code === 'string' ? failure.code : undefined,
          typeof failure?.next === 'string' ? failure.next : undefined,
        );
      }

      if (response.ok && response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        const dispatchFrame = (frame: string) => {
          let eventName = 'message';
          let frameSeq = 0;
          const dataLines: string[] = [];
          for (const rawLine of frame.split('\n')) {
            const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
            if (!line || line.startsWith(':')) continue;
            if (line.startsWith('id:')) {
              const parsed = Number(line.slice(3).trim());
              if (Number.isFinite(parsed) && parsed > 0) frameSeq = Math.trunc(parsed);
            } else if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).replace(/^ /, ''));
            }
          }
          if (dataLines.length === 0) return;
          let payload: unknown;
          try {
            payload = JSON.parse(dataLines.join('\n'));
          } catch {
            return;
          }
          state.receivedFrame = true;
          if (frameSeq > 0) {
            if (frameSeq <= lastSeq) return;
            lastSeq = frameSeq;
          }
          onEvent?.({ seq: frameSeq, event: eventName, data: payload });
          if (eventName === 'done') {
            state.finished = { value: payload as TResult };
          } else if (eventName === 'error') {
            state.terminalError = durableJobApiError(
              payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null,
              '后台任务执行失败，请重试。',
            );
          }
        };

        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            state.receivedFrame = true;
            buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
            let boundary = buffer.indexOf('\n\n');
            while (boundary >= 0) {
              const frame = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              if (frame.trim()) dispatchFrame(frame);
              if (state.finished || state.terminalError) break;
              boundary = buffer.indexOf('\n\n');
            }
            if (state.finished || state.terminalError) break;
          }
          if (!state.finished && !state.terminalError) {
            buffer += decoder.decode();
            if (buffer.trim()) dispatchFrame(buffer);
          }
        } finally {
          reader.cancel().catch(() => {});
        }
      }
    } catch (error) {
      if (signal?.aborted || isAbortLike(error)) throw abortError();
      if (error instanceof ApiError && [400, 401, 403, 404].includes(error.status)) throw error;
    }

    if (state.terminalError) throw state.terminalError;
    if (state.finished) return state.finished.value;
    if (signal?.aborted) throw abortError();

    // 流意外断开（切后台、休眠、网络波动或容器重启）：先查一次权威状态，已完成就直接返回
    try {
      const latest = await getDurableJob<TResult>(jobId, signal);
      if (latest.status === 'done') {
        onEvent?.({ seq: latest.lastSeq, event: 'done', data: latest.result });
        return latest.result as TResult;
      }
      if (latest.status === 'failed' || latest.status === 'cancelled') {
        const err = durableJobApiError(latest.error, latest.status === 'cancelled' ? '任务已取消。' : '后台任务执行失败，请重试。');
        onEvent?.({
          seq: latest.lastSeq,
          event: 'error',
          data: { message: err.message, code: err.code, status: err.status, ...(err.stage ? { stage: err.stage } : {}), ...(err.next ? { next: err.next } : {}) },
        });
        throw err;
      }
    } catch (pollError) {
      if (signal?.aborted || isAbortLike(pollError)) throw abortError();
      if (pollError instanceof ApiError && pollError.status !== 502 && pollError.status !== 503 && pollError.status !== 504) {
        throw pollError;
      }
    }

    if (state.receivedFrame) attempt = 0;
    attempt += 1;
    if (attempt > MAX_RETRIES) {
      throw new ApiError(0, '连接多次中断，任务仍在后台运行，请稍后刷新查看进度。', 'stream_reconnect_exhausted');
    }
    const delayMs = Math.min(8_000, Math.round(500 * Math.pow(1.5, attempt - 1)));
    await waitForReconnect(delayMs, signal);
  }
}

export async function runDurableJob<TResult = unknown>(
  kind: string,
  requestIdValue: string,
  input: Record<string, unknown>,
  options: {
    signal?: AbortSignal;
    onJob?: (job: DurableJobRecord<TResult>) => void;
    onEvent?: (event: DurableJobStreamEvent) => void;
  } = {},
): Promise<TResult> {
  const job = await startDurableJob<TResult>(kind, requestIdValue, input, options.signal);
  options.onJob?.(job);
  if (job.status === 'done') return job.result as TResult;
  if (job.status === 'failed' || job.status === 'cancelled') {
    throw durableJobApiError(job.error, job.status === 'cancelled' ? '任务已取消。' : '后台任务执行失败，请重试。');
  }
  return subscribeDurableJobEvents<TResult>(job.id, options.onEvent, options.signal, 0);
}

export interface GenerateTextbookInput {
  requestId: string;
  topic?: string;
  conceptId?: string;
  mode?: 'full' | 'cheatsheet';
}

export interface GenerateTextbookResponse {
  id: string;
  title: string;
  mode: 'full' | 'cheatsheet';
  blockCount: number;
  href: string;
  basisCount: number;
}

export async function generatePersonalTextbook(
  input: GenerateTextbookInput,
  options?: { signal?: AbortSignal; onJob?: (job: DurableJobRecord<GenerateTextbookResponse>) => void },
): Promise<GenerateTextbookResponse> {
  try {
    return await runDurableJob<GenerateTextbookResponse>(
      'textbook_generate',
      input.requestId,
      input as unknown as Record<string, unknown>,
      options,
    );
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 405)) {
      return api<GenerateTextbookResponse>('/textbooks/generate', {
        method: 'POST',
        body: input,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    }
    throw error;
  }
}

export interface AuthorQuestionsInput {
  requestId: string;
  mode: 'concept_gap' | 'mistake_variant';
  conceptId?: string;
  sourceQuestionId?: string;
  attemptId?: string;
  count?: 1 | 2 | 3;
  issuePaper?: boolean;
  forceGenerate?: boolean;
  format?: QuestionAuthorFormat;
}

export type QuestionAuthorFormat = 'auto' | 'text' | 'interactive';

export interface AuthoredQuestionSummary {
  id: string;
  prompt: string;
  difficulty?: string;
  href: string;
  format?: 'text' | 'interactive';
  verification?: {
    status: 'verified' | 'conflict' | 'unverified';
    method: string;
    pythonChecked?: boolean;
    summary?: string;
  };
}

export interface AuthorQuestionsResponse {
  questions: AuthoredQuestionSummary[];
  paperId?: string;
  paperHref?: string;
  source?: 'variant_pool' | 'ai_authored';
  selectionPlan?: QuestionSelectionPlan;
}

// 与域 3 W2-1 契约精确对齐的可解释选题方案。
export interface SelectionPlanSelectedItem {
  readonly id: string;
  readonly rev: number;
  readonly title: string;
  readonly prompt: string;
  readonly estMin: number;
  readonly infoGain: number | null;
  readonly reasonCode: 'probe-unknown' | 'reduce-uncertainty' | 'semantic-fallback';
  readonly reasonLabel: string;
  readonly uncertainty:
    | { readonly kind: 'unknown'; readonly reason: string; readonly needed: string }
    | { readonly kind: 'interval'; readonly low: number; readonly high: number }
    | null;
  readonly coveredConcepts: readonly string[];
  readonly matchReasons: readonly string[];
  readonly score: number;
  readonly novelty: 'same' | 'isomorphic' | 'transfer';
}

export interface SelectionPlanEliminatedItem {
  readonly id: string;
  readonly rev: number;
  readonly title: string;
  readonly reasonCode:
    | 'exposed_attempted' | 'exposed_posttest' | 'exposed_help'
    | 'variant_spoiled' | 'explicit_exclude' | 'over_budget'
    | 'low_info_gain' | 'unmapped_concepts' | 'duplicate_coverage';
  readonly reasonLabel: string;
  readonly detail: string;
  readonly estMin?: number;
  readonly infoGain?: number | null;
}

export interface SelectionPlanCoverageItem {
  readonly target: string;
  readonly conceptId?: string;
  readonly status: 'covered_high_gain' | 'covered_low_evidence' | 'uncovered_no_question' | 'uncovered_all_exposed';
  readonly statusLabel: string;
  readonly matchedQuestionIds: readonly string[];
}

export interface SelectionPlanGapItem {
  readonly kind: 'zero_question_concept' | 'all_exposed_need_variant' | 'error_stage_unaddressed' | 'budget_shortfall' | 'deriver_unavailable';
  readonly target?: string;
  readonly conceptId?: string;
  readonly errorStage?: string;
  readonly detail: string;
  readonly suggestedAction?: 'author_concept_gap' | 'author_mistake_variant';
}

export interface QuestionSelectionPlan {
  readonly selected: readonly SelectionPlanSelectedItem[];
  readonly eliminated: readonly SelectionPlanEliminatedItem[];
  readonly estimatedMinutes: number;
  readonly coverageReport: readonly SelectionPlanCoverageItem[];
  readonly gaps: readonly SelectionPlanGapItem[];
  readonly deriverStatus:
    | { readonly kind: 'ok'; readonly methodVersion: 'plan/information-gain@1' | 'plan/information-gain@2' }
    | { readonly kind: 'unavailable'; readonly reason: string };
  readonly exposureLockCount: number;
}

export function describeAuthoringOrigin(response: AuthorQuestionsResponse): string | null {
  if (response.source === 'variant_pool') {
    return '秒开 · 命中题库未曝光同族变式';
  }
  const verified = response.questions.filter((question) => question.verification?.status === 'verified');
  if (verified.length > 0) {
    return verified.some((question) => question.verification?.pythonChecked)
      ? '已过独立双解 + Python 验算'
      : '已过独立双解验算';
  }
  return null;
}

export async function authorIqdbQuestions(
  input: AuthorQuestionsInput,
  options?: { signal?: AbortSignal; onJob?: (job: DurableJobRecord<AuthorQuestionsResponse>) => void },
): Promise<AuthorQuestionsResponse> {
  try {
    return await runDurableJob<AuthorQuestionsResponse>(
      'iqdb_author',
      input.requestId,
      input as unknown as Record<string, unknown>,
      options,
    );
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 405)) {
      return api<AuthorQuestionsResponse>('/iqdb/author', {
        method: 'POST',
        body: input,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    }
    throw error;
  }
}

export interface AuthoringUiError {
  kind: 'model_unavailable' | 'no_basis' | 'model_failed' | 'failed';
  message: string;
  actionHref?: string;
  actionLabel?: string;
}

export function describeAuthoringError(error: unknown): AuthoringUiError {
  if (error instanceof ApiError) {
    if (error.status === 503 || error.code === 'model_unavailable') return {
      kind: 'model_unavailable',
      message: '尚未配置可用的 AI 模型，请先前往设置配置模型后再试。',
      actionHref: '/me?section=settings',
      actionLabel: '前往配置模型',
    };
    if (error.status === 404) return {
      kind: 'no_basis',
      message: error.message || '当前还没有足够的学习资料或练习记录作为依据，请先交入资料或完成至少一次练习。',
      actionHref: '/intake',
      actionLabel: '去交入资料',
    };
    if (error.status === 502 || error.code === 'model_failed') return {
      kind: 'model_failed',
      message: error.message || 'AI 生成暂时失败，请稍后重试。',
    };
    return {kind: 'failed', message: error.message || '生成暂时失败，请稍后重试。'};
  }
  return {
    kind: 'failed',
    message: error instanceof Error && error.message ? error.message : '生成暂时失败，请检查网络后重试。',
  };
}

export async function api<T>(
  path: string,
  options: { method?: "POST" | "PUT" | "PATCH" | "DELETE"; body?: object; signal?: AbortSignal; cache?: RequestCache } = {},
): Promise<T> {
  const body = options.body;
  let watermark:string|undefined;
  if (options.method === 'POST' && guardedPath(path)) {
    if (!body || !('requestId' in body) || typeof body.requestId !== 'string') throw new Error('缺少提交标识。');
    watermark = bindDeletionWatermark(body.requestId);
    if ('deletionWatermark' in body && body.deletionWatermark !== watermark)
      throw new Error('提交与原删除水位不符。');
    await synchronizeDeletion();
  }
  const response = await fetch(`/api${path}`, {
    ...(options.method && { method: options.method }),
    ...(options.cache && { cache: options.cache }),
    ...(options.signal && { signal: options.signal }),
    ...(options.body && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(watermark === undefined ? body : {...body,deletionWatermark:watermark}),
    }),
  });
  if (watermark !== undefined) verifyGenerationReceipt(response,watermark);
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    throw new ApiError(response.status, typeof failure?.error === 'string' ? failure.error : undefined,
      typeof failure?.code === 'string' ? failure.code : undefined,
      typeof failure?.next === 'string' ? failure.next : undefined);
  }
  return response.json() as Promise<T>;
}

export function sessionPath(id: string) {
  return `/sessions/${encodeURIComponent(id)}`;
}

export function requestId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();

  // A local HTTP installation may not expose randomUUID outside localhost.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const parts = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${parts.slice(0, 8)}-${parts.slice(8, 12)}-4${parts.slice(13, 16)}-8${parts.slice(17, 20)}-${parts.slice(20)}`;
}

export function remembered(key: string) {
  try {
    return localStorage.getItem(`mangekyo:${key}`);
  } catch {
    return null;
  }
}

export function remember(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(`mangekyo:${key}`);
    else localStorage.setItem(`mangekyo:${key}`, value);
  } catch {
    // The current conversation still works when storage is disabled.
  }
}

export function submissionId() { return recordNewSubmission(requestId()); }

export function deletedSubmission(error:unknown) {
  return error instanceof ApiError && (error.status === 410 || error.code === 'deletion_watermark_stale');
}

export interface OnboardingStatus {
  needsOnboarding?: boolean;
  completed: boolean;
  hasGoal: boolean;
  hasDisciplines: boolean;
  hasConcepts: boolean;
  hasQuestions: boolean;
  hasMemory: boolean;
  hasModel: boolean;
  currentDate: string;
  timeZone: string;
  goalText: string;
  disciplineCount: number;
  conceptCount: number;
  questionCount: number;
  upcomingExamCount: number;
}

export interface OnboardingQuickPrefs {
  stage?: string;
  dailyMinutes?: number;
  campaign?: 'steady' | 'sprint' | 'recovery';
  teachingStyle?: string;
}

export interface OnboardingProposeInput {
  profileText: string;
  timeZone: string;
  quickPrefs?: OnboardingQuickPrefs | undefined;
  mode?: 'llm' | 'offline_manual' | undefined;
}

export interface OnboardingCompletedExam {
  subject: string;
  examName: string;
  status: 'completed' | 'upcoming' | 'exempt';
  confidence: 'high' | 'needs_confirm';
  reason: string;
}

export interface OnboardingUpcomingExam {
  id: string;
  title: string;
  date: string;
  dateCertainty: 'exact' | 'estimated';
  scope: string[];
  weights: { topic: string; weight: number }[];
  note: string;
}

export interface OnboardingProposal {
  learnerSummary: {
    headline: string;
    stage: string;
    regionOrSchool: string;
    selectedSubjects: string[];
    inferredPeriod: string;
    dailyMinutes: number;
    teachingStyle: string;
  };
  examStatus: {
    completedExams: OnboardingCompletedExam[];
    upcomingExams: OnboardingUpcomingExam[];
  };
  studyPlan: {
    goalText: string;
    campaign: 'steady' | 'sprint' | 'recovery';
    dailyWindow: { weekday: number | null; start: number; end: number; label: string };
    progressTopics: { topic: string; stage: 'current' | 'preview' }[];
    companionMemo: string;
    preferenceNotes: string[];
  };
  disciplines: {
    key: string;
    title: string;
    learningScope: string;
    mastery: string;
    assessment: string[];
    boundaries: string[];
  }[];
  knowledgeGraph: {
    concepts: {
      key: string;
      subject: string;
      title: string;
      summary: string;
      semesterTag: string;
      selected: boolean;
    }[];
    edges: {
      fromKey: string;
      toKey: string;
      kind: 'prereq_of' | 'related_to';
      rationale: string;
    }[];
  };
  starterQuestions: {
    key: string;
    subject: string;
    title: string;
    prompt: string;
    answer: string;
    rubric: string;
    conceptKeys: string[];
    difficulty: 'foundation' | 'core' | 'stretch';
    selected: boolean;
    parts?: {
      key: string;
      label: string;
      prompt: string;
      answer: string;
      rubric: string;
      conceptKeys: string[];
    }[];
  }[];
  meta: {
    generatedAt: string;
    currentDate: string;
    timeZone: string;
    source: 'llm' | 'offline_manual';
    model?: string;
    honestyNote: string;
  };
}

export interface OnboardingProposeResponse {
  proposal: OnboardingProposal;
}

export type OnboardingStreamStageId =
  | 'connect'
  | 'profile_exams'
  | 'disciplines_plan'
  | 'knowledge_graph'
  | 'starter_questions'
  | 'verify';

export type OnboardingStreamFindingKind =
  | 'subject'
  | 'exam'
  | 'discipline'
  | 'concept'
  | 'edge'
  | 'question'
  | 'goal'
  | 'search'
  | 'verify'
  | 'repair';

export type OnboardingStreamEvent =
  | { event: 'meta'; data: { model?: string; currentDate?: string; timeZone?: string } }
  | { event: 'stage'; data: { stage: OnboardingStreamStageId; status: 'active' | 'done' | 'error'; detail?: string } }
  | { event: 'thinking'; data: { stage: OnboardingStreamStageId; delta: string } }
  | { event: 'finding'; data: { stage: OnboardingStreamStageId; kind: OnboardingStreamFindingKind; label: string; detail?: string } }
  | { event: 'done'; data: { proposal: OnboardingProposal; mode?: 'llm' | 'offline_manual' } }
  | { event: 'error'; data: { message: string; code?: string; stage?: OnboardingStreamStageId; next?: string } };

export interface OnboardingStreamResult {
  proposal: OnboardingProposal;
  mode?: 'llm' | 'offline_manual' | undefined;
}

function onboardingStreamFailure(
  message: string,
  code?: string,
  next?: string,
  stage?: OnboardingStreamStageId,
): ApiError & { stage?: OnboardingStreamStageId } {
  const failure = new ApiError(0, message, code, next) as ApiError & { stage?: OnboardingStreamStageId };
  if (stage) failure.stage = stage;
  return failure;
}

/**
 * 通过持久后台任务 `/api/jobs` (kind: 'onboarding') 启动冷启动推演并订阅自动重连 SSE。
 * 切后台、断网、刷新或服务端重启均不会中断后台推演；服务端未部署 `/api/jobs`（404/405）时回退同步端点。
 */
export async function proposeOnboardingStream(
  input: OnboardingProposeInput,
  onEvent: (event: OnboardingStreamEvent) => void,
  signal?: AbortSignal,
  options?: { requestId?: string; onJob?: (job: DurableJobRecord<OnboardingStreamResult>) => void },
): Promise<OnboardingStreamResult> {
  let job: DurableJobRecord<OnboardingStreamResult>;
  try {
    job = await startDurableJob<OnboardingStreamResult>(
      'onboarding',
      options?.requestId ?? requestId(),
      input as unknown as Record<string, unknown>,
      signal,
    );
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 405)) {
      onEvent({ event: 'stage', data: { stage: 'connect', status: 'active', detail: '正在请求方案生成…' } });
      const fallback = await proposeOnboarding(input, signal);
      const result: OnboardingStreamResult = {
        proposal: fallback.proposal,
        mode: fallback.proposal.meta?.source === 'offline_manual' ? 'offline_manual' : 'llm',
      };
      onEvent({ event: 'done', data: { proposal: result.proposal, ...(result.mode ? { mode: result.mode } : {}) } });
      return result;
    }
    if (error instanceof ApiError) {
      const stage = (error as ApiError & { stage?: OnboardingStreamStageId }).stage;
      onEvent({
        event: 'error',
        data: {
          message: error.message,
          ...(error.code ? { code: error.code } : {}),
          ...(stage ? { stage } : {}),
          ...(error.next ? { next: error.next } : {}),
        },
      });
    }
    throw error;
  }

  options?.onJob?.(job);
  if (job.status === 'done' && job.result?.proposal) {
    const result: OnboardingStreamResult = {
      proposal: job.result.proposal,
      ...(job.result.mode ? { mode: job.result.mode } : {}),
    };
    onEvent({ event: 'done', data: { proposal: result.proposal, ...(result.mode ? { mode: result.mode } : {}) } });
    return result;
  }
  if (job.status === 'failed' || job.status === 'cancelled') {
    const err = durableJobApiError(job.error, '推演暂时失败，请重试。') as ApiError & { stage?: OnboardingStreamStageId };
    onEvent({
      event: 'error',
      data: {
        message: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(err.stage ? { stage: err.stage } : {}),
        ...(err.next ? { next: err.next } : {}),
      },
    });
    throw err;
  }

  const forwardedEvents = new Set(['meta', 'stage', 'thinking', 'finding', 'done', 'error']);
  const result = await subscribeDurableJobEvents<OnboardingStreamResult>(
    job.id,
    ev => {
      if (forwardedEvents.has(ev.event)) {
        onEvent({ event: ev.event, data: ev.data } as OnboardingStreamEvent);
      }
    },
    signal,
    0,
  );
  if (!result?.proposal) {
    throw onboardingStreamFailure('推演已完成但未返回方案，请重试。');
  }
  return result;
}

export interface OnboardingApplyInput {
  requestId: string;
  proposal: OnboardingProposal;
}

export interface OnboardingApplyResponse {
  applied: {
    goalId: string;
    ruleCount: number;
    disciplineCount: number;
    conceptCount: number;
    edgeCount: number;
    questionCount: number;
    memoryUpdated: boolean;
    skippedExistingConcepts: number;
  };
  links: {
    today: string;
    graph: string;
    bank: string;
    companion: string;
    me: string;
  };
}

export function onboardingStatus() {
  return api<OnboardingStatus>('/onboarding/status', { cache: 'no-store' });
}

export function proposeOnboarding(input: OnboardingProposeInput, signal?: AbortSignal) {
  return api<OnboardingProposeResponse>('/onboarding/propose', {
    method: 'POST',
    body: input,
    ...(signal ? { signal } : {}),
  });
}

export function applyOnboarding(input: OnboardingApplyInput) {
  return api<OnboardingApplyResponse>('/onboarding/apply', {
    method: 'POST',
    body: { requestId: input.requestId, proposal: input.proposal },
  });
}

export interface ResearchMaintenanceRunResponse {
  ran: boolean;
  reason: string;
  rationale?: string;
  proposedEdges: number;
  prepNoteId?: string | null;
}

export async function runAdversarialActivity<TResult>(
  body: Record<string, unknown> & { requestId: string },
  signal?: AbortSignal,
): Promise<TResult> {
  try {
    return await runDurableJob<TResult>('adversarial_activity', body.requestId, body, { ...(signal ? { signal } : {}) });
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 405)) {
      return api<TResult>('/activities/adversarial', { method: 'POST', body, ...(signal ? { signal } : {}) });
    }
    throw error;
  }
}

export async function runResearchMaintenance(signal?: AbortSignal) {
  const reqId = requestId();
  try {
    return await runDurableJob<ResearchMaintenanceRunResponse>('research_maintenance', reqId, { force: true }, { ...(signal ? { signal } : {}) });
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 405)) {
      return api<ResearchMaintenanceRunResponse>('/research/maintenance/run', {
        method: 'POST',
        body: { requestId: reqId },
        ...(signal ? { signal } : {}),
      });
    }
    throw error;
  }
}

export type RecordFlowMasteryLevel = 'unknown' | 'fragile' | 'developing' | 'solid';

export interface RecordFlowIdentity {
  id: string;
  rev: number;
  kind: string;
  title: string;
  subject?: string;
  updatedAt: string | null;
  author: string;
}

export interface RecordFlowMastery {
  level: RecordFlowMasteryLevel;
  score: number | null;
  retrievability: number | null;
  evidenceCount: number;
}

export interface RecordFlowMisconception {
  id: string;
  summary: string;
  errorStage?: string;
  status: string;
  supportCount: number;
  contradictCount: number;
  evidenceHref?: string;
}

export interface RecordFlowAttempt {
  paperId: string;
  paperTitle: string;
  attemptId: string;
  itemId: string;
  verdict: string;
  errorStage?: string;
  scoreText?: string;
  occurredAt: string | null;
  href: string;
}

export interface RecordFlowDiscussion {
  sessionId: string;
  turnId: string;
  title: string;
  excerpt: string;
  occurredAt: string | null;
  href: string;
}

export interface RecordFlowProvenance {
  readonly id: string;
  readonly rev?: number;
  readonly kind: string;
  readonly title: string;
  readonly relation: string;
  readonly originBadge: string;
  readonly excerpt?: string;
  readonly href: string | null;
}

export interface RecordFlowNeighbor {
  id: string;
  title: string;
  kind: string;
  relation: string;
  direction: 'in' | 'out';
  href: string;
}

export interface RecordFlowNextAction {
  kind: 'practice' | 'review_mistake' | 'ask_companion' | 'open_graph';
  label: string;
  href: string;
}

export interface RecordFlowView {
  identity: RecordFlowIdentity;
  mastery: RecordFlowMastery;
  misconceptions: readonly RecordFlowMisconception[];
  attempts: readonly RecordFlowAttempt[];
  discussions: readonly RecordFlowDiscussion[];
  graphNeighbors: readonly RecordFlowNeighbor[];
  nextActions: readonly RecordFlowNextAction[];
  readonly provenance?: readonly RecordFlowProvenance[];
  readonly derived?: readonly RecordFlowProvenance[];
}

export interface WorkspaceRecordFlowSummary {
  masteryLevel?: RecordFlowMasteryLevel;
  errorStageCount: number;
  attemptCount: number;
  discussionCount: number;
  neighborCount: number;
  conceptTags: readonly string[];
  readonly originLabel?: string;
}

export function workspaceRecordFlow(id: string, signal?: AbortSignal) {
  return api<RecordFlowView>('/workspace/records/' + encodeURIComponent(id) + '/flow', signal ? { signal } : {});
}

export type GraphQuickPaperResponse =
  | {
      kind: 'paper';
      paperId: string;
      title: string;
      questionCount: number;
      reason?: string;
      href: string;
    }
  | {
      kind: 'empty';
      suggestedAction?: string;
      reason?: string;
    };

export function issueGraphQuickPaper(
  nodeId: string,
  idOrOptions: string | { readonly requestId?: string; readonly count?: number; readonly durationMinutes?: number } = requestId(),
) {
  const opts = typeof idOrOptions === 'string' ? { requestId: idOrOptions } : idOrOptions;
  return api<GraphQuickPaperResponse>(
    `/knowledge/graph/${encodeURIComponent(nodeId)}/quick-paper`,
    {
      method: 'POST',
      body: {
        requestId: opts.requestId ?? requestId(),
        ...(opts.count !== undefined ? { count: opts.count } : {}),
        ...(opts.durationMinutes !== undefined ? { durationMinutes: opts.durationMinutes } : {}),
      },
    },
  );
}

export type GoalLifecycleStatus = 'active' | 'paused' | 'completed' | 'exited';
export interface TodayGoalSnapshot { id: string; rev: number; text: string | null; status: GoalLifecycleStatus; }
export function updateTodayGoalStatus(input: { id: string; expectedRev: number; status: GoalLifecycleStatus; requestId?: string }) {
  return api<{ id: string; rev: number }>('/today/goal', {
    method: 'POST',
    body: { id: input.id, expectedRev: input.expectedRev, status: input.status, requestId: input.requestId ?? requestId() },
  });
}

export async function downloadLearnerArchive(): Promise<{ filename: string; factCount: number; derivationCount: number; deletionWatermark: string }> {
  const response = await fetch('/api/data/export', { cache: 'no-store' });
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    throw new ApiError(response.status, typeof failure?.error === 'string' ? failure.error : '导出失败，请稍后重试。');
  }
  const text = await response.text();
  const parsed = JSON.parse(text) as { exportedAt?: string; deletionWatermark?: string; summary?: { factCount?: number; derivationCount?: number } };
  const day = typeof parsed.exportedAt === 'string' ? parsed.exportedAt.slice(0, 10) : new Date().toISOString().slice(0, 10);
  const filename = `mangekyo-export-${day}.json`;
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url; link.download = filename;
  document.body.appendChild(link); link.click(); link.remove();
  URL.revokeObjectURL(url);
  return { filename, factCount: parsed.summary?.factCount ?? 0, derivationCount: parsed.summary?.derivationCount ?? 0, deletionWatermark: parsed.deletionWatermark ?? '0' };
}

export interface ShadowModelScoreSummary {
  eligible: number; scored: number; probabilityCoverage: number | null;
  brier: number | null; calibrationError: number | null; classificationError: number | null;
}
export interface ShadowCalibrationComparisonReport {
  verdict: 'insufficient_sample' | 'shadow_wins_ready' | 'keep_active' | 'tied_keep_active';
  verdictReason: string; shadowMethod: string | null; recordedMethod: string | null;
  brierDelta: number | null; eceDelta: number | null; nextEvidenceNeeded: number;
  contaminatedCount: number; missingIndependentCount: number; hardGatePassed: boolean;
  recorded: ShadowModelScoreSummary; shadow: ShadowModelScoreSummary; baseline: ShadowModelScoreSummary;
}
export function fetchShadowCalibrationComparisons(signal?: AbortSignal) {
  return api<ShadowCalibrationComparisonReport>('/retention/comparisons', { cache: 'no-store', ...(signal ? { signal } : {}) });
}

export interface PlaybookEffectivenessItemSummary {
  playbookId: string; version: number; strategyId: string; title: string;
  bucket: 'verified' | 'demoted' | 'inconclusive';
  posttestCompletedCount: number; deliveredCount: number; openedCount: number;
  stickyProtected: boolean; reasonLabel: string;
}
export interface PlaybookEffectivenessResponse {
  carePaused: boolean; honestyNote?: string;
  verifiedPlaybooks: PlaybookEffectivenessItemSummary[];
  demotedStrategies: PlaybookEffectivenessItemSummary[];
  inconclusive: PlaybookEffectivenessItemSummary[];
  summary: { totalCount: number; verifiedCount: number; demotedCount: number; inconclusiveCount: number };
}
export function fetchPlaybookEffectiveness(signal?: AbortSignal) {
  return api<PlaybookEffectivenessResponse>('/research/playbooks/effectiveness', { cache: 'no-store', ...(signal ? { signal } : {}) });
}

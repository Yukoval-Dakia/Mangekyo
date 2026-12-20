export const DEFAULT_TTFT_MS = 90_000;
export const DEFAULT_IDLE_MS = 60_000;
export const DEFAULT_MAX_RETRIES = 5;
export const DEFAULT_RETRY_BASE_MS = 1_000;

export type WatchdogTimeoutReason = 'ttft' | 'idle' | 'aborted';
export type StreamWatchdogOptions = Readonly<{ ttftMs?: number | undefined; idleMs?: number | undefined; signal?: AbortSignal | undefined }>;
export type StreamWatchdog = Readonly<{
  signal: AbortSignal; ttftMs: number; idleMs: number;
  phase(): 'ttft' | 'idle'; reason(): WatchdogTimeoutReason | undefined;
  touch(): void; message(subject?: string): string; dispose(): void;
}>;

export type FatalProviderErrorKind = 'quota' | 'auth';
export type StructuredProviderError = Readonly<{
  type?: string | undefined;
  code?: string | undefined;
  param?: string | undefined;
}>;

const STRUCTURED_TOKEN_RE = /^[a-z0-9_.:-]{1,64}$/i;
const QUOTA_ERROR_CODES = new Set([
  'insufficient_quota', 'insufficient_balance', 'insufficient_credits', 'quota_exceeded',
  'billing_hard_limit_reached', 'billing_not_active', 'billing_error', 'payment_required', 'arrearage',
]);
const AUTH_ERROR_CODES = new Set([
  'authentication_error', 'permission_error', 'invalid_api_key', 'authentication_failed', 'unauthorized',
  'permission_denied', 'access_denied', 'account_deactivated', 'account_suspended', 'invalid_key',
]);
const REASONING_PARAMS = new Set([
  'reasoning_effort', 'reasoning', 'thinking', 'output_config', 'output_config.effort',
]);
const PARAM_REJECTION_CODES = new Set([
  'unsupported_parameter', 'unknown_parameter', 'invalid_parameter', 'invalid_value', 'unsupported_value',
]);
const TRUNCATION_ERROR_CODES = new Set([
  'max_tokens', 'length_limit_exceeded', 'reasoning_max_tokens', 'output_length_exceeded',
]);
const RETRYABLE_PROVIDER_ERROR_CODES = new Set([
  'rate_limit_exceeded', 'rate_limit_error', 'too_many_requests',
  'overloaded_error', 'overloaded', 'server_overloaded',
  'service_unavailable', 'temporarily_unavailable',
]);
const TRANSIENT_NETWORK_TIMEOUT_CODES = new Set([
  'ETIMEDOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT',
]);
const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  ...TRANSIENT_NETWORK_TIMEOUT_CODES,
  'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ENETRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ECONNREFUSED',
  'ERR_STREAM_PREMATURE_CLOSE', 'ERR_SOCKET_CLOSED',
  'ERR_HTTP2_STREAM_ERROR', 'ERR_HTTP2_GOAWAY_SESSION', 'ERR_HTTP2_SESSION_ERROR',
  'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'UND_ERR_DESTROYED',
]);

const asStructuredToken = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return STRUCTURED_TOKEN_RE.test(trimmed) ? trimmed.toLowerCase() : undefined;
};

export function extractStructuredProviderError(value: unknown): StructuredProviderError | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const root = value as Record<string, unknown>;
  const nested = root.error && typeof root.error === 'object' && !Array.isArray(root.error)
    ? (root.error as Record<string, unknown>) : root;
  const type = asStructuredToken(nested.type ?? root.type);
  const code = asStructuredToken(nested.code ?? root.code);
  const param = asStructuredToken(nested.param ?? root.param);
  return type || code || param ? { ...(type && { type }), ...(code && { code }), ...(param && { param }) } : undefined;
}

export function parseStructuredProviderError(raw: string): StructuredProviderError | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    return extractStructuredProviderError(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
}

export function isStructuredReasoningParamError(structured?: StructuredProviderError): boolean {
  if (!structured?.param || !REASONING_PARAMS.has(structured.param)) return false;
  return (structured.code !== undefined && PARAM_REJECTION_CODES.has(structured.code)) ||
    structured.type === 'invalid_request_error';
}

export function isStructuredTruncationError(structured?: StructuredProviderError): boolean {
  return (structured?.code !== undefined && TRUNCATION_ERROR_CODES.has(structured.code)) ||
    (structured?.type !== undefined && TRUNCATION_ERROR_CODES.has(structured.type));
}

export function isStructuredRetryableProviderError(structured?: StructuredProviderError): boolean {
  return (structured?.code !== undefined && RETRYABLE_PROVIDER_ERROR_CODES.has(structured.code)) ||
    (structured?.type !== undefined && RETRYABLE_PROVIDER_ERROR_CODES.has(structured.type));
}

export function classifyTransientStreamNetworkError(error: unknown): 'timeout' | 'disconnect' | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object' && !seen.has(current); depth++) {
    seen.add(current);
    const record = current as { name?: unknown; code?: unknown; cause?: unknown };
    const code = typeof record.code === 'string' ? record.code.trim().toUpperCase() : undefined;
    if ((code && TRANSIENT_NETWORK_TIMEOUT_CODES.has(code)) || record.name === 'TimeoutError') return 'timeout';
    if (code && TRANSIENT_NETWORK_ERROR_CODES.has(code)) return 'disconnect';
    current = record.cause;
  }
  return undefined;
}

export function quotaRejectionReason(status: number | undefined) {
  const tag = status ? `HTTP ${status}` : '服务拒绝';
  return `模型服务余额或额度不足（${tag}），请充值或切换其他模型。`;
}

export function formatFatalProviderError(kind: FatalProviderErrorKind, status: number | undefined): string {
  if (kind === 'quota') return quotaRejectionReason(status);
  const tag = status ? `HTTP ${status}` : '服务拒绝';
  return `模型服务鉴权或权限不足（${tag}），请检查 API Key 或供应商权限配置。`;
}

export function classifyFatalProviderErrorKind(
  status: number | undefined, structured?: StructuredProviderError,
): FatalProviderErrorKind | undefined {
  if (status === 402) return 'quota';
  const tokens = [structured?.code, structured?.type].filter((v): v is string => v !== undefined);
  if (tokens.some(token => QUOTA_ERROR_CODES.has(token))) return 'quota';
  if (status === 401 || status === 403) return 'auth';
  if (tokens.some(token => AUTH_ERROR_CODES.has(token))) return 'auth';
  return undefined;
}

export function classifyFatalProviderError(
  status: number | undefined, structuredOrJson?: StructuredProviderError | string,
): string | undefined {
  const structured = typeof structuredOrJson === 'string'
    ? parseStructuredProviderError(structuredOrJson) : structuredOrJson;
  const kind = classifyFatalProviderErrorKind(status, structured);
  return kind ? formatFatalProviderError(kind, status) : undefined;
}

export function retryBackoffMs(attempt: number, baseMs: number, retryAfter?: string | null): number {
  const headerSeconds = retryAfter ? Number(retryAfter.trim()) : Number.NaN;
  if (Number.isFinite(headerSeconds) && headerSeconds > 0) return Math.min(20_000, Math.max(baseMs, Math.round(headerSeconds * 1000)));
  return baseMs <= 0 ? 0 : Math.min(15_000, Math.round(baseMs * Math.pow(2, attempt - 1) * (0.85 + Math.random() * 0.3)));
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('aborted'));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(new Error('aborted')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function normalizeWatchdogMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.max(10, Math.min(600_000, Math.trunc(value))) : fallback;
}

const formatDurationZh = (ms: number) => (ms >= 1000 ? `${Math.round(ms / 1000)} 秒` : `${ms} 毫秒`);

export function createStreamWatchdog(options: StreamWatchdogOptions = {}): StreamWatchdog {
  const ttftMs = normalizeWatchdogMs(options.ttftMs, DEFAULT_TTFT_MS);
  const idleMs = normalizeWatchdogMs(options.idleMs, DEFAULT_IDLE_MS);
  const controller = new AbortController();
  let currentPhase: 'ttft' | 'idle' = 'ttft', abortReason: WatchdogTimeoutReason | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined, disposed = false;

  const clearTimer = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined; } };
  const trigger = (reason: WatchdogTimeoutReason) => {
    if (disposed || controller.signal.aborted) return;
    abortReason = reason;
    clearTimer();
    controller.abort(new Error(`stream_watchdog_${reason}`));
  };
  const arm = (delayMs: number, reason: 'ttft' | 'idle') => {
    clearTimer();
    if (!disposed && !controller.signal.aborted) { timer = setTimeout(() => trigger(reason), delayMs); timer.unref?.(); }
  };
  const onExternalAbort = () => trigger('aborted');
  if (options.signal) {
    if (options.signal.aborted) trigger('aborted');
    else options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  if (!controller.signal.aborted) arm(ttftMs, 'ttft');

  return {
    signal: controller.signal, ttftMs, idleMs,
    phase: () => currentPhase,
    reason: () => abortReason,
    touch() {
      if (!disposed && !controller.signal.aborted) { currentPhase = 'idle'; arm(idleMs, 'idle'); }
    },
    message(subject = '模型') {
      if (abortReason === 'aborted') return `${subject}请求已取消。`;
      if (abortReason === 'idle') return `${subject}长时间无响应（连续 ${formatDurationZh(idleMs)} 未收到新输出），请重试或切换更稳定的模型。`;
      return `等待${subject}首字响应超时（单轮超过 ${formatDurationZh(ttftMs)} 未收到首个输出），请重试或切换更快的模型。`;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimer();
      options.signal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

export async function runWithWatchdog<T>(
  work: Promise<T>, watchdog: StreamWatchdog, makeError: (reason: WatchdogTimeoutReason, message: string) => Error, subject?: string,
): Promise<T> {
  work.catch(() => undefined);
  if (watchdog.signal.aborted) {
    const err = makeError(watchdog.reason() ?? 'aborted', watchdog.message(subject));
    watchdog.dispose();
    throw err;
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(makeError(watchdog.reason() ?? 'aborted', watchdog.message(subject)));
    watchdog.signal.addEventListener('abort', onAbort, { once: true });
  });
  try { return await Promise.race([work, abortPromise]); }
  finally {
    if (onAbort) watchdog.signal.removeEventListener('abort', onAbort);
    watchdog.dispose();
  }
}

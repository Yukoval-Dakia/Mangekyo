export const DEFAULT_TTFT_MS = 90_000;
export const DEFAULT_IDLE_MS = 60_000;
export const DEFAULT_MAX_RETRIES = 5;
export const DEFAULT_RETRY_BASE_MS = 1_000;

export type WatchdogTimeoutReason = 'ttft' | 'idle' | 'aborted';
export type StreamWatchdogOptions = {
  readonly ttftMs?: number | undefined;
  readonly idleMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
};
export type StreamWatchdog = {
  readonly signal: AbortSignal;
  readonly ttftMs: number;
  readonly idleMs: number;
  phase(): 'ttft' | 'idle';
  reason(): WatchdogTimeoutReason | undefined;
  touch(): void;
  message(subject?: string): string;
  dispose(): void;
};

const billingErrorRe =
  /insufficient[_\s-]*(quota|balance|credit|credits|fund|funds)|credit[_\s-]*balance.*(low|exhausted|insufficient)|exceeded your current quota|quota[_\s-]*exceeded|out of credits?|billing[_\s-]*(hard[_\s-]*limit|not[_\s-]*active|error)|payment[_\s-]*required|arrearage|余额不足|额度不足|额度已用尽|欠费|账单异常/i;
const authErrorRe =
  /invalid[_\s-]*api[_\s-]*key|incorrect api key|authentication[_\s-]*failed|unauthorized|permission[_\s-]*denied|access[_\s-]*denied|account.*(suspended|deactivated|banned|disabled)|api key.*(expired|revoked|invalid)|密钥无效|无权限|权限不足|鉴权失败/i;

export function classifyFatalProviderError(status: number | undefined, detail: string): string | undefined {
  const tag = status ? `HTTP ${status}` : '服务拒绝';
  if (status === 402 || billingErrorRe.test(detail)) {
    return `模型服务余额或额度不足（${tag}），请充值或切换其他模型。`;
  }
  if (status === 401 || status === 403 || authErrorRe.test(detail)) {
    return `模型服务鉴权或权限不足（${tag}），请检查 API Key 或供应商权限配置。`;
  }
  return undefined;
}

export function retryBackoffMs(attempt: number, baseMs: number, retryAfter?: string | null): number {
  const headerSeconds = retryAfter ? Number(retryAfter.trim()) : Number.NaN;
  if (Number.isFinite(headerSeconds) && headerSeconds > 0) {
    return Math.min(20_000, Math.max(baseMs, Math.round(headerSeconds * 1000)));
  }
  return baseMs <= 0
    ? 0
    : Math.min(15_000, Math.round(baseMs * Math.pow(2, attempt - 1) * (0.85 + Math.random() * 0.3)));
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('aborted'));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function normalizeWatchdogMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.max(10, Math.min(600_000, Math.trunc(value)))
    : fallback;
}

const formatDurationZh = (ms: number) => (ms >= 1000 ? `${Math.round(ms / 1000)} 秒` : `${ms} 毫秒`);

export function createStreamWatchdog(options: StreamWatchdogOptions = {}): StreamWatchdog {
  const ttftMs = normalizeWatchdogMs(options.ttftMs, DEFAULT_TTFT_MS);
  const idleMs = normalizeWatchdogMs(options.idleMs, DEFAULT_IDLE_MS);
  const controller = new AbortController();
  let currentPhase: 'ttft' | 'idle' = 'ttft';
  let abortReason: WatchdogTimeoutReason | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const trigger = (reason: WatchdogTimeoutReason) => {
    if (disposed || controller.signal.aborted) return;
    abortReason = reason;
    clearTimer();
    controller.abort(new Error(`stream_watchdog_${reason}`));
  };
  const arm = (delayMs: number, reason: 'ttft' | 'idle') => {
    clearTimer();
    if (!disposed && !controller.signal.aborted) {
      timer = setTimeout(() => trigger(reason), delayMs);
      timer.unref?.();
    }
  };
  const onExternalAbort = () => trigger('aborted');
  if (options.signal) {
    if (options.signal.aborted) trigger('aborted');
    else options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  if (!controller.signal.aborted) arm(ttftMs, 'ttft');

  return {
    signal: controller.signal,
    ttftMs,
    idleMs,
    phase: () => currentPhase,
    reason: () => abortReason,
    touch() {
      if (!disposed && !controller.signal.aborted) {
        currentPhase = 'idle';
        arm(idleMs, 'idle');
      }
    },
    message(subject = '模型') {
      if (abortReason === 'aborted') return `${subject}请求已取消。`;
      if (abortReason === 'idle') {
        return `${subject}长时间无响应（连续 ${formatDurationZh(idleMs)} 未收到新输出），请重试或切换更稳定的模型。`;
      }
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
  work: Promise<T>,
  watchdog: StreamWatchdog,
  makeError: (reason: WatchdogTimeoutReason, message: string) => Error,
  subject?: string,
): Promise<T> {
  if (watchdog.signal.aborted) {
    const reason = watchdog.reason() ?? 'aborted';
    const message = watchdog.message(subject);
    watchdog.dispose();
    work.catch(() => undefined);
    throw makeError(reason, message);
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(makeError(watchdog.reason() ?? 'aborted', watchdog.message(subject)));
    watchdog.signal.addEventListener('abort', onAbort, { once: true });
  });
  work.catch(() => undefined);
  try {
    return await Promise.race([work, abortPromise]);
  } finally {
    if (onAbort) watchdog.signal.removeEventListener('abort', onAbort);
    watchdog.dispose();
  }
}

export const DEFAULT_TTFT_MS = 90_000;
export const DEFAULT_IDLE_MS = 60_000;

export type WatchdogTimeoutReason = 'ttft' | 'idle' | 'aborted';
export type StreamWatchdogOptions = { readonly ttftMs?: number | undefined; readonly idleMs?: number | undefined; readonly signal?: AbortSignal | undefined };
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

export function normalizeWatchdogMs(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(10, Math.min(600_000, Math.trunc(value)));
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

  const clearTimer = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined; } };
  const trigger = (reason: WatchdogTimeoutReason) => {
    if (disposed || controller.signal.aborted) return;
    abortReason = reason;
    clearTimer();
    controller.abort(new Error(`stream_watchdog_${reason}`));
  };
  const arm = (delayMs: number, reason: 'ttft' | 'idle') => {
    clearTimer();
    if (disposed || controller.signal.aborted) return;
    timer = setTimeout(() => trigger(reason), delayMs);
    timer.unref?.();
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
      if (disposed || controller.signal.aborted) return;
      currentPhase = 'idle';
      arm(idleMs, 'idle');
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

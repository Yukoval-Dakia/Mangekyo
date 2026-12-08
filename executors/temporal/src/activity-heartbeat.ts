import { AsyncLocalStorage } from 'node:async_hooks';
import { cancellationSignal, heartbeat } from '@temporalio/activity';
import { ApplicationFailure, CancelledFailure } from '@temporalio/common';

type HeartbeatLease = {
  lastProgressAt: number;
  readonly now: () => number;
  readonly sendHeartbeat: () => void;
  readonly signal: AbortSignal | undefined;
};

const activeLease = new AsyncLocalStorage<HeartbeatLease>();

/** Record forward progress inside an active Temporal activity without attaching business payloads. */
export function reportActivityProgress(): boolean {
  const lease = activeLease.getStore();
  if (!lease || lease.signal?.aborted) return false;
  lease.lastProgressAt = lease.now();
  try {
    lease.sendHeartbeat();
  } catch {
    // Outside a live Temporal activity context (e.g. direct unit execution).
  }
  return true;
}

export interface ActivityHeartbeatOptions {
  readonly intervalMs: number;
  readonly stallTimeoutMs: number;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly sendHeartbeat?: () => void;
}

/** Periodically report forward progress while an active long-running task (LLM/extraction/prep) executes. */
export async function withActivityProgressPulse<T>(
  run: () => Promise<T>,
  options: { readonly intervalMs?: number; readonly signal?: AbortSignal } = {},
): Promise<T> {
  const intervalMs = Math.max(10, options.intervalMs ?? 12_000);
  reportActivityProgress();
  const timer = setInterval(() => {
    if (options.signal?.aborted) {
      clearInterval(timer);
      return;
    }
    reportActivityProgress();
  }, intervalMs);
  timer.unref();
  try {
    return await run();
  } finally {
    clearInterval(timer);
  }
}

/**
 * Progress-gated activity heartbeat: renews liveness while progress was reported within
 * `stallTimeoutMs` and not cancelled; stops heartbeating on stall so `heartbeatTimeout` fires.
 */
export async function runWithActivityHeartbeat<T>(
  run: () => Promise<T>,
  options: ActivityHeartbeatOptions,
): Promise<T> {
  const now = options.now ?? Date.now;
  const sendHeartbeat = options.sendHeartbeat ?? (() => heartbeat());
  const lease: HeartbeatLease = { lastProgressAt: now(), now, sendHeartbeat, signal: options.signal };
  return activeLease.run(lease, async () => {
    const timer = setInterval(() => {
      if (lease.signal?.aborted || now() - lease.lastProgressAt >= options.stallTimeoutMs) {
        clearInterval(timer);
        return;
      }
      sendHeartbeat();
    }, options.intervalMs);
    timer.unref();
    try {
      return await run();
    } finally {
      clearInterval(timer);
    }
  });
}

export function opaqueApplicationFailure(message: string, type: string, nonRetryable = false): ApplicationFailure {
  const failure = ApplicationFailure.create({ message, type, nonRetryable });
  delete failure.stack;
  return failure;
}

export function opaqueCancelledFailure(message: string): CancelledFailure {
  const failure = new CancelledFailure(message);
  delete failure.stack;
  return failure;
}

export async function runGuardedActivity<T>(
  run: (signal: AbortSignal) => Promise<T>,
  options: {
    readonly intervalMs: number; readonly stallTimeoutMs: number;
    readonly cancelLabel: string; readonly failureMessage: string; readonly failureType: string;
  },
): Promise<T> {
  const signal = cancellationSignal();
  try {
    return await runWithActivityHeartbeat(() => run(signal), {
      intervalMs: options.intervalMs, stallTimeoutMs: options.stallTimeoutMs, signal,
    });
  } catch {
    if (cancellationSignal().aborted) throw opaqueCancelledFailure(options.cancelLabel);
    throw opaqueApplicationFailure(options.failureMessage, options.failureType, false);
  }
}

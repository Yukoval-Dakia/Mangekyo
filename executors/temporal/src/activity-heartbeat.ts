import { AsyncLocalStorage } from 'node:async_hooks';
import { cancellationSignal, heartbeat } from '@temporalio/activity';
import { ApplicationFailure, CancelledFailure } from '@temporalio/common';

type ActivityAttempt = Readonly<{ scope: string; number: number }>;

type HeartbeatLease = {
  readonly attempt: ActivityAttempt | undefined;
  lastProgressAt: number;
  readonly now: () => number;
  readonly sendHeartbeat: () => void;
  readonly signal: AbortSignal | undefined;
  readonly stall: AbortController;
  stallSignal?: AbortSignal;
};

/** Abort signal of the in-flight heartbeated activity, including the local stall watchdog (A7-05). */
export const activeActivitySignal = (): AbortSignal | undefined => activeLease.getStore()?.stallSignal;

const activeLease = new AsyncLocalStorage<HeartbeatLease>();
export function activeActivityAttempt() {
  const lease = activeLease.getStore();
  return lease?.attempt && { identity: lease.attempt, abort: () => lease.stall.abort() };
}

/** Record forward progress inside an active Temporal activity without attaching business payloads. */
export function reportActivityProgress(deferHeartbeat = false): boolean {
  const lease = activeLease.getStore();
  if (!lease || (lease.stallSignal ?? lease.signal)?.aborted) return false;
  lease.lastProgressAt = lease.now();
  // High-frequency stream reads only renew the lease. The lane timer sends the heartbeat.
  if (deferHeartbeat) return true;
  try {
    lease.sendHeartbeat();
  } catch {
    // Outside a live Temporal activity context (e.g. direct unit execution).
  }
  return true;
}

export interface ActivityHeartbeatOptions {
  readonly attempt?: ActivityAttempt;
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
    if (options.signal?.aborted) clearInterval(timer);
    else reportActivityProgress();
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
 * A stalled lease also aborts locally (A7-05): an activity can only learn of its heartbeat-timeout
 * cancellation through heartbeats, so a run left in flight would keep holding the model stream
 * and database transaction while the server retry executes the same work concurrently.
 */
export async function runWithActivityHeartbeat<T>(
  run: (stallSignal?: AbortSignal) => Promise<T>,
  options: ActivityHeartbeatOptions,
): Promise<T> {
  const now = options.now ?? Date.now;
  const sendHeartbeat = options.sendHeartbeat ?? (() => heartbeat());
  const stall = new AbortController();
  const lease: HeartbeatLease = { lastProgressAt: now(), now, sendHeartbeat, signal: options.signal, attempt: options.attempt, stall };
  return activeLease.run(lease, async () => {
    lease.stallSignal = lease.signal ? AbortSignal.any([lease.signal, stall.signal]) : stall.signal;
    const timer = setInterval(() => {
      if (lease.stallSignal?.aborted || now() - lease.lastProgressAt >= options.stallTimeoutMs) {
        stall.abort();
        clearInterval(timer);
      } else sendHeartbeat();
    }, options.intervalMs);
    timer.unref();
    try {
      return await run(lease.stallSignal);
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
    return await runWithActivityHeartbeat(stallSignal => run(stallSignal ?? signal), {
      intervalMs: options.intervalMs, stallTimeoutMs: options.stallTimeoutMs, signal,
    });
  } catch {
    if (cancellationSignal().aborted) throw opaqueCancelledFailure(options.cancelLabel);
    throw opaqueApplicationFailure(options.failureMessage, options.failureType, false);
  }
}

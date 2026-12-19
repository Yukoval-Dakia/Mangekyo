import { opaqueApplicationFailure, runGuardedActivity } from './activity-heartbeat.ts';
import {
  facultyOrchestratorRequest,
  isFacultyOrchestratorRequest,
  type FacultyCruiseDecision,
  type FacultyOrchestratorRequest,
} from './faculty-orchestrator.ts';
import { DEFAULT_HEARTBEAT_STALL_TIMEOUT_MS } from './lanes.ts';

type FacultyResult = FacultyCruiseDecision | { status: 'skipped'; recheckAtMs: number };
export type AdvanceFaculty = (request: FacultyOrchestratorRequest, signal: AbortSignal) => Promise<FacultyResult>;
export type RunFacultyChild = (executionRef: string, signal: AbortSignal) => Promise<void>;

function projectDecision(decision: FacultyResult): FacultyCruiseDecision | undefined {
  if (decision?.status === 'disabled') return { status: 'disabled' };
  if (decision?.status === 'advanced') {
    return typeof decision.spawnedChildren === 'number' && Number.isSafeInteger(decision.spawnedChildren)
      ? { status: 'advanced', spawnedChildren: decision.spawnedChildren }
      : { status: 'advanced' };
  }
  // A skipped model pass still sleeps until the next beat or a wake signal.
  if (decision?.status !== 'waiting' && decision?.status !== 'skipped') return undefined;
  const deferred = decision.status === 'waiting' && decision.weeklyAuditDeferred
    ? { weeklyAuditDeferred: true as const } : {};
  const { recheckAtMs } = decision;
  if (recheckAtMs === undefined) return { status: 'waiting', ...deferred };
  if (!Number.isSafeInteger(recheckAtMs) || recheckAtMs <= 0) return undefined;
  return { status: 'waiting', recheckAtMs, ...deferred };
}

export function createFacultyActivity(
  advance: AdvanceFaculty,
  heartbeatOptions?: { readonly intervalMs?: number; readonly stallTimeoutMs?: number },
) {
  const intervalMs = heartbeatOptions?.intervalMs ?? 3_000;
  const stallTimeoutMs = heartbeatOptions?.stallTimeoutMs ?? 180_000;
  return async (request: FacultyOrchestratorRequest): Promise<FacultyCruiseDecision> => {
    if (!isFacultyOrchestratorRequest(request)) {
      throw opaqueApplicationFailure('Faculty activity failed', 'InvalidFacultyRequest', true);
    }
    const forwarded = facultyOrchestratorRequest(
      request.orchestratorRef,
      request.wakeRef,
      request.wakeHint,
      request.lastSlowWeek,
      request.cruiseAtMs,
    );
    const decision = await runGuardedActivity(async signal => projectDecision(await advance(forwarded, signal)), {
      intervalMs, stallTimeoutMs,
      cancelLabel: 'Faculty cruise cancelled', failureMessage: 'Faculty activity failed', failureType: 'FacultyAdvanceFailed',
    });
    if (decision === undefined) {
      throw opaqueApplicationFailure('Faculty activity failed', 'InvalidFacultyDecision', true);
    }
    return decision;
  };
}

export function createFacultyChildActivity(
  run: RunFacultyChild,
  heartbeatOptions?: { readonly intervalMs?: number; readonly stallTimeoutMs?: number },
) {
  const intervalMs = heartbeatOptions?.intervalMs ?? 5_000;
  const stallTimeoutMs = heartbeatOptions?.stallTimeoutMs ?? DEFAULT_HEARTBEAT_STALL_TIMEOUT_MS;
  return async (executionRef: string): Promise<void> => {
    if (typeof executionRef !== 'string' || !executionRef) {
      throw opaqueApplicationFailure('Faculty activity failed', 'InvalidExecutionRef', true);
    }
    await runGuardedActivity(signal => run(executionRef, signal), {
      intervalMs, stallTimeoutMs,
      cancelLabel: 'Faculty child cancelled', failureMessage: 'Faculty activity failed', failureType: 'FacultyChildFailed',
    });
  };
}

import { opaqueApplicationFailure, runGuardedActivity } from './activity-heartbeat.ts';
import { coordinatorRequest, isCoordinatorRequest, type CoordinatorDecision, type CoordinatorRequest } from './coordinator.ts';
import type { AdvanceFaculty, RunFacultyChild } from './faculty-activity.ts';

export type AdvanceCoordinator = ((request: CoordinatorRequest, signal: AbortSignal) => Promise<CoordinatorDecision>) & {
  readonly faculty?: {
    readonly advance: AdvanceFaculty;
    readonly runChild: RunFacultyChild;
  };
};

function projectDecision(decision: CoordinatorDecision): CoordinatorDecision | undefined {
  if (decision?.status === 'advanced') return { status: 'advanced' };
  if (decision?.status === 'disabled') return { status: 'disabled' };
  if (decision?.status !== 'waiting') return undefined;
  const { recheckAtMs } = decision;
  if (recheckAtMs === undefined) return { status: 'waiting' };
  return Number.isSafeInteger(recheckAtMs) && recheckAtMs > 0 ? { status: 'waiting', recheckAtMs } : undefined;
}

export function createCoordinatorActivity(
  advance: AdvanceCoordinator,
  heartbeatOptions?: { readonly intervalMs?: number; readonly stallTimeoutMs?: number },
) {
  const intervalMs = heartbeatOptions?.intervalMs ?? 3_000;
  const stallTimeoutMs = heartbeatOptions?.stallTimeoutMs ?? 45_000;
  return async (request: CoordinatorRequest): Promise<CoordinatorDecision> => {
    if (!isCoordinatorRequest(request)) {
      throw opaqueApplicationFailure('Coordinator activity failed', 'InvalidCoordinatorRequest', true);
    }
    const { coordinatorRef, wakeRef } = request;
    const decision = await runGuardedActivity(
      async signal => projectDecision(await advance(coordinatorRequest(coordinatorRef, wakeRef), signal)),
      {
        intervalMs,
        stallTimeoutMs,
        cancelLabel: 'Coordinator activity cancelled',
        failureMessage: 'Coordinator activity failed',
        failureType: 'CoordinatorAdvanceFailed',
      },
    );
    if (decision === undefined) {
      throw opaqueApplicationFailure('Coordinator activity failed', 'InvalidCoordinatorDecision', true);
    }
    return decision;
  };
}

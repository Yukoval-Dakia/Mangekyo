import { cancellationSignal, heartbeat } from '@temporalio/activity';
import { ApplicationFailure, CancelledFailure } from '@temporalio/common';
import {
  facultyOrchestratorRequest, isFacultyOrchestratorRequest,
  type FacultyCruiseDecision, type FacultyOrchestratorRequest,
} from './faculty-orchestrator.ts';

export type AdvanceFaculty = (request: FacultyOrchestratorRequest, signal: AbortSignal) => Promise<FacultyCruiseDecision>;
export type RunFacultyChild = (executionRef: string, signal: AbortSignal) => Promise<void>;

function facultyFailure(type: string, nonRetryable: boolean): ApplicationFailure {
  const failure = ApplicationFailure.create({ message: 'Faculty activity failed', type, nonRetryable });
  delete failure.stack;
  return failure;
}

function cancelled(label: string): CancelledFailure {
  const failure = new CancelledFailure(label);
  delete failure.stack;
  return failure;
}

function projectDecision(decision: FacultyCruiseDecision): FacultyCruiseDecision | undefined {
  switch (decision?.status) {
    case 'advanced':
      return typeof decision.spawnedChildren === 'number' && Number.isSafeInteger(decision.spawnedChildren)
        ? { status: 'advanced', spawnedChildren: decision.spawnedChildren }
        : { status: 'advanced' };
    case 'disabled':
      return { status: 'disabled' };
    case 'waiting': {
      const { recheckAtMs } = decision;
      if (recheckAtMs === undefined) return { status: 'waiting' };
      if (Number.isSafeInteger(recheckAtMs) && recheckAtMs > 0) return {
        status: 'waiting', recheckAtMs, ...(decision.weeklyAuditDeferred ? { weeklyAuditDeferred: true } : {}),
      };
    }
  }
  return undefined;
}

export function createFacultyActivity(advance: AdvanceFaculty) {
  return async (request: FacultyOrchestratorRequest): Promise<FacultyCruiseDecision> => {
    if (!isFacultyOrchestratorRequest(request)) throw facultyFailure('InvalidFacultyRequest', true);
    const timer = setInterval(() => heartbeat(), 3000);
    timer.unref();
    let decision: FacultyCruiseDecision | undefined;
    try {
      decision = projectDecision(
        await advance(facultyOrchestratorRequest(request.orchestratorRef, request.wakeRef, request.wakeHint), cancellationSignal()),
      );
    } catch {
      if (cancellationSignal().aborted) throw cancelled('Faculty cruise cancelled');
      throw facultyFailure('FacultyAdvanceFailed', false);
    } finally {
      clearInterval(timer);
    }
    if (decision === undefined) throw facultyFailure('InvalidFacultyDecision', true);
    return decision;
  };
}

export function createFacultyChildActivity(run: RunFacultyChild) {
  return async (executionRef: string): Promise<void> => {
    if (typeof executionRef !== 'string' || !executionRef) throw facultyFailure('InvalidExecutionRef', true);
    const timer = setInterval(() => heartbeat(), 5000);
    timer.unref();
    try {
      await run(executionRef, cancellationSignal());
    } catch {
      if (cancellationSignal().aborted) throw cancelled('Faculty child cancelled');
      throw facultyFailure('FacultyChildFailed', false);
    } finally {
      clearInterval(timer);
    }
  };
}

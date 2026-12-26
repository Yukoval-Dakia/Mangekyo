import {
  allHandlersFinished, ApplicationFailure, condition, continueAsNew, defineSignal, isCancellation,
  makeContinueAsNewFunc, ParentClosePolicy, patched, proxyActivities, setHandler, startChild,
  WorkflowIdReusePolicy, workflowInfo,
} from '@temporalio/workflow';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/common';
import {
  facultyDispatchSignal, facultyOrchestratorWorkflowId, facultyWakeSignal,
  isFacultyOrchestratorRequest, isFacultyWakeHint, planFacultyCruiseStep,
  type FacultyCruiseDecision, type FacultyOrchestratorRequest, type FacultyPendingWake, type FacultyWakeHint,
} from './faculty-orchestrator.ts';
import { isOpaqueUlid } from './ref.ts';
import { facultyChildAgent } from './child-agent-workflow.ts';
import { advanceCoordinator } from './coordinator-workflow.ts';

const wakeFaculty = defineSignal<[wakeRef: string, wakeHint?: FacultyWakeHint]>(facultyWakeSignal);
const dispatchChild = defineSignal<[executionRef: string]>(facultyDispatchSignal);
const minimumRecheckDelayMs = 5_000;
const weekMs = 7 * 86_400_000;
const mondayOffsetMs = 4 * 86_400_000;
const weekAt = (now: number) => Math.floor((now - mondayOffsetMs) / weekMs);
const upgradeFacultyAsNew = makeContinueAsNewFunc<typeof facultyOrchestrator>({
  initialVersioningBehavior: 'AUTO_UPGRADE',
});
const { advanceFaculty } = proxyActivities<{
  advanceFaculty(request: FacultyOrchestratorRequest): Promise<FacultyCruiseDecision>;
}>({
  startToCloseTimeout: '5 minutes',
  heartbeatTimeout: '15 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 3 },
});

function shouldContinueFaculty(): boolean {
  const info = workflowInfo();
  return info.continueAsNewSuggested || info.targetWorkerDeploymentVersionChanged;
}

async function continueFaculty(orchestratorRef: string, pendingWakes: readonly FacultyPendingWake[], lastSlowWeek: number): Promise<never> {
  await condition(allHandlersFinished);
  const next = { orchestratorRef, pendingWakes, lastSlowWeek };
  if (workflowInfo().targetWorkerDeploymentVersionChanged) return upgradeFacultyAsNew(next);
  return continueAsNew<typeof facultyOrchestrator>(next);
}

/**
 * Per-learner scheduling brain. Thin durable loop: every cruise is executed by the
 * advanceFaculty activity against the host-owned runtime implementation. The workflow
 * itself never performs model or database work; it only holds wake state and timers.
 */
export async function facultyOrchestrator(input: FacultyOrchestratorRequest): Promise<void> {
  if (!isFacultyOrchestratorRequest(input) || workflowInfo().workflowId !== facultyOrchestratorWorkflowId(input.orchestratorRef)) {
    throw ApplicationFailure.nonRetryable('Invalid faculty orchestrator input', 'InvalidFacultyRequest');
  }
  const { orchestratorRef } = input;
  const directDurableJobs = patched('faculty-direct-durable-jobs');
  const pendingWakes: FacultyPendingWake[] = [...input.pendingWakes ?? []];
  if (input.wakeRef) pendingWakes.unshift({ ref: input.wakeRef, ...(input.wakeHint ? { hint: input.wakeHint } : {}) });
  let worklistAt = Infinity;
  let cruiseAt = 0;
  let unified = false;
  let lastSlowWeek = input.lastSlowWeek ?? weekAt(Date.now()) - 1;
  setHandler(wakeFaculty, (wakeRef, wakeHint) => {
    // Worklist signals only invalidate the due time. PG owns every pending item and watermark.
    if (wakeHint?.source === 'worklist' && isOpaqueUlid(wakeRef) && isFacultyWakeHint(wakeHint)) {
      worklistAt = 0;
      return;
    }
    if (isOpaqueUlid(wakeRef) && (wakeHint === undefined || isFacultyWakeHint(wakeHint))) {
      if (unified && !wakeHint) worklistAt = 0; // Configuration changes invalidate both deadlines.
      if (!directDurableJobs) pendingWakes.length = 0;
      if (!pendingWakes.some(item => item.ref === wakeRef))
        pendingWakes.push({ ref: wakeRef, ...(wakeHint === undefined ? {} : { hint: wakeHint }) });
    }
  });
  if (!directDurableJobs) setHandler(dispatchChild, async executionRef => {
    if (!isOpaqueUlid(executionRef)) return;
    try {
      await startChild(facultyChildAgent, {
        workflowId: executionRef, args: [executionRef],
        parentClosePolicy: ParentClosePolicy.ABANDON,
        workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
      });
    } catch (error) {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
    }
  });
  // A new signal must also release the condition reconstructed from a pre-upgrade history.
  const hasWake = () => pendingWakes.length > 0 || worklistAt === 0;
  const deadline = (at: number) => Math.max(Date.now() + minimumRecheckDelayMs, at);
  const waitForNext = () => condition(hasWake, Math.max(1, Math.min(cruiseAt, worklistAt) - Date.now()));

  for (;;) {
    // Check inside the loop so an open run can switch after replaying its old commands.
    if (patched('faculty-worklist-v1') && !unified) {
      unified = true;
      worklistAt = 0;
    }
    if (unified && worklistAt <= Date.now()) {
      worklistAt = Infinity;
      try {
        const due = await advanceCoordinator({ coordinatorRef: orchestratorRef });
        if (due.status === 'disabled' && !hasWake()) return;
        if (worklistAt !== 0) worklistAt = due.status === 'waiting' ? deadline(due.recheckAtMs ?? Infinity) : 0;
      } catch (error) {
        if (isCancellation(error)) throw error;
        // A failed worksheet cannot consume an unrelated watch or weekly wake.
        worklistAt = Math.min(worklistAt, Date.now() + 60_000);
      }
      if (shouldContinueFaculty()) return continueFaculty(orchestratorRef, pendingWakes, lastSlowWeek);
      if (!pendingWakes.length && cruiseAt > Date.now()) {
        if (worklistAt > Date.now()) await waitForNext();
        continue;
      }
    }
    const nowMs = Date.now();
    const week = weekAt(nowMs);
    const { request, ranSlow } = planFacultyCruiseStep(
      orchestratorRef, pendingWakes, lastSlowWeek, week, nowMs, directDurableJobs,
    );
    let decision: FacultyCruiseDecision;
    try {
      decision = await advanceFaculty(request);
    } catch (error) {
      if (isCancellation(error) || (!unified && !hasWake())) throw error;
      if (pendingWakes.length || !unified) {
        if (shouldContinueFaculty()) return continueFaculty(orchestratorRef, pendingWakes, lastSlowWeek);
        continue;
      }
      // Exhausted activity retries must not strand the worklist. Do not replay the failed event.
      decision = { status: 'waiting', recheckAtMs: Date.now() + 30 * 60_000, weeklyAuditDeferred: true };
    }
    if (decision.status === 'disabled' && !hasWake()) {
      await condition(allHandlersFinished);
      if (!hasWake()) return;
    }
    const deferred = decision.status === 'waiting' && decision.weeklyAuditDeferred === true;
    if (ranSlow && !deferred && decision.status !== 'disabled') lastSlowWeek = week;

    if (shouldContinueFaculty()) {
      return continueFaculty(orchestratorRef, pendingWakes, lastSlowWeek);
    }

    if (decision.status !== 'waiting') {
      cruiseAt = 0;
      continue;
    }
    const slowAt = (lastSlowWeek + 1) * weekMs + mondayOffsetMs;
    const next = decision.recheckAtMs ?? slowAt;
    cruiseAt = deadline(deferred ? next : Math.min(slowAt, next));
    if (!hasWake()) await waitForNext();
  }
}

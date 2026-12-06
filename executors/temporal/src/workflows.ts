import { ActivityFailure, ApplicationFailure, isCancellation, proxyActivities, workflowInfo } from '@temporalio/workflow';
import { isTemporalLane, TEMPORAL_LANE_POLICIES, type TemporalLane } from './lanes.ts';
import { validateExecutionRef } from './ref.ts';
import { readWorkFailureCause, type WorkFailureCause } from './work-failure.ts';

export { mangekyoCoordinator } from './coordinator-workflow.ts';
export { facultyOrchestrator } from './faculty-orchestrator-workflow.ts';
export { facultyChildAgent } from './child-agent-workflow.ts';

function laneActivityOptions(lane: TemporalLane) {
  const policy = TEMPORAL_LANE_POLICIES[lane];
  return {
    startToCloseTimeout: policy.startToCloseTimeout,
    heartbeatTimeout: policy.heartbeatTimeout,
    retry: {
      initialInterval: policy.retryInitialInterval,
      maximumInterval: policy.retryMaximumInterval,
      maximumAttempts: policy.maxAttempts,
    },
  };
}

// A teaching turn can make sequential multi-minute calls; keep startToClose aligned with lane policies.
const { executeWork } = proxyActivities<{ executeWork(executionRef: string): Promise<void> }>(
  laneActivityOptions('interactive-fast'),
);
const { executeInteractiveFast } = proxyActivities<{ executeInteractiveFast(executionRef: string): Promise<void> }>(
  laneActivityOptions('interactive-fast'),
);
const { executeUserAsync } = proxyActivities<{ executeUserAsync(executionRef: string): Promise<void> }>(
  laneActivityOptions('user-async'),
);
const { executeBgSpeculative } = proxyActivities<{ executeBgSpeculative(executionRef: string): Promise<void> }>(
  laneActivityOptions('bg-staff-speculative'),
);
const { recordWorkFailure } = proxyActivities<{
  recordWorkFailure(executionRef: string, cause?: WorkFailureCause): Promise<void>;
}>({
  startToCloseTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumInterval: '1 minute', maximumAttempts: 10 },
});

async function handleWorkFailure(executionRef: string, error: unknown): Promise<never> {
  if (error instanceof ActivityFailure && !isCancellation(error)) {
    const cause = error.cause instanceof ApplicationFailure ? readWorkFailureCause(error.cause.type) : undefined;
    // Histories without a classified failure retain the original activity command.
    if (cause) await recordWorkFailure(executionRef, cause);
    else await recordWorkFailure(executionRef);
  }
  throw error;
}

export async function mangekyoWork(executionRef: string): Promise<void> {
  try {
    validateExecutionRef(executionRef);
    if (executionRef !== workflowInfo().workflowId) throw new TypeError();
  } catch {
    throw ApplicationFailure.nonRetryable('Invalid Temporal execution reference', 'InvalidExecutionRef');
  }
  try {
    await executeWork(executionRef);
  } catch (error) {
    await handleWorkFailure(executionRef, error);
  }
}

export async function mangekyoLaneWork(executionRef: string, lane: TemporalLane): Promise<void> {
  try {
    validateExecutionRef(executionRef);
    if (executionRef !== workflowInfo().workflowId || !isTemporalLane(lane)) throw new TypeError();
  } catch {
    throw ApplicationFailure.nonRetryable('Invalid Temporal execution reference or lane', 'InvalidExecutionRef');
  }
  try {
    if (lane === 'interactive-fast') await executeInteractiveFast(executionRef);
    else if (lane === 'user-async') await executeUserAsync(executionRef);
    else await executeBgSpeculative(executionRef);
  } catch (error) {
    await handleWorkFailure(executionRef, error);
  }
}

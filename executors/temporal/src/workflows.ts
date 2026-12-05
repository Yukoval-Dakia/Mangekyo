import { ActivityFailure, ApplicationFailure, isCancellation, proxyActivities, workflowInfo } from '@temporalio/workflow';
import { isTemporalLane, type TemporalLane } from './lanes.ts';
import { validateExecutionRef } from './ref.ts';
import { readWorkFailureCause, type WorkFailureCause } from './work-failure.ts';

export { mangekyoCoordinator } from './coordinator-workflow.ts';
export { facultyOrchestrator } from './faculty-orchestrator-workflow.ts';
export { facultyChildAgent } from './child-agent-workflow.ts';

const { executeWork } = proxyActivities<{
  executeWork(executionRef: string): Promise<void>;
}>({
  // A teaching turn can make five sequential three-minute calls, including one repair.
  startToCloseTimeout: '20 minutes',
  heartbeatTimeout: '10 seconds',
  retry: {
    initialInterval: '1 second',
    maximumInterval: '1 minute',
    maximumAttempts: 4,
  },
});

const { executeInteractiveFast } = proxyActivities<{
  executeInteractiveFast(executionRef: string): Promise<void>;
}>({
  startToCloseTimeout: '20 minutes',
  heartbeatTimeout: '10 seconds',
  retry: { initialInterval: '1 second', maximumInterval: '1 minute', maximumAttempts: 4 },
});

const { executeUserAsync } = proxyActivities<{
  executeUserAsync(executionRef: string): Promise<void>;
}>({
  startToCloseTimeout: '30 minutes',
  heartbeatTimeout: '15 seconds',
  retry: { initialInterval: '1 second', maximumInterval: '1 minute', maximumAttempts: 5 },
});

const { executeBgSpeculative } = proxyActivities<{
  executeBgSpeculative(executionRef: string): Promise<void>;
}>({
  startToCloseTimeout: '30 minutes',
  heartbeatTimeout: '15 seconds',
  retry: { initialInterval: '2 seconds', maximumInterval: '2 minutes', maximumAttempts: 3 },
});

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

import { ApplicationFailure, isCancellation, proxyActivities, workflowInfo } from '@temporalio/workflow';
import { TEMPORAL_LANE_POLICIES } from './lanes.ts';
import { validateExecutionRef } from './ref.ts';

/**
 * Parallel child-agent execution unit spawned by the faculty orchestrator for a
 * `Now` decision branch. Job identity is the execution reference, so a killed worker
 * resumes without re-dispatching or double-charging.
 */
const childPolicy = TEMPORAL_LANE_POLICIES['bg-staff-speculative'];
const { runFacultyChild } = proxyActivities<{ runFacultyChild(executionRef: string): Promise<void> }>({
  startToCloseTimeout: childPolicy.startToCloseTimeout,
  heartbeatTimeout: childPolicy.heartbeatTimeout,
  retry: {
    initialInterval: childPolicy.retryInitialInterval,
    maximumInterval: childPolicy.retryMaximumInterval,
    maximumAttempts: childPolicy.maxAttempts,
  },
});
const { recordWorkFailure } = proxyActivities<{ recordWorkFailure(executionRef: string): Promise<void> }>({
  startToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 10 },
});

export async function facultyChildAgent(executionRef: string): Promise<void> {
  try {
    validateExecutionRef(executionRef);
    if (workflowInfo().workflowId !== executionRef) throw new TypeError();
  } catch {
    throw ApplicationFailure.nonRetryable('Invalid faculty child execution reference', 'InvalidExecutionRef');
  }
  try {
    await runFacultyChild(executionRef);
  } catch (error) {
    if (!isCancellation(error)) await recordWorkFailure(executionRef);
    throw error;
  }
}

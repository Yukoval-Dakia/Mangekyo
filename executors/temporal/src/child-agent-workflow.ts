import { ApplicationFailure, isCancellation, proxyActivities, workflowInfo } from '@temporalio/workflow';
import { validateExecutionRef } from './ref.ts';

export const facultyChildAgentWorkflowType = 'facultyChildAgent';

/**
 * Parallel child-agent execution unit spawned by the faculty orchestrator for a
 * `Now` decision branch. The single durable step is the faculty_child durable job,
 * executed in-process with heartbeat + cooperative cancellation. Job identity is
 * the execution reference, so a killed worker resumes without re-dispatching or
 * double-charging (effect identities settle inside the job itself).
 */
const { runFacultyChild } = proxyActivities<{
  runFacultyChild(executionRef: string): Promise<void>;
}>({
  startToCloseTimeout: '30 minutes',
  heartbeatTimeout: '15 seconds',
  retry: {
    initialInterval: '2 seconds',
    maximumInterval: '2 minutes',
    maximumAttempts: 3,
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

import { WorkflowIdConflictPolicy, WorkflowIdReusePolicy } from '@temporalio/common';
import type { Client } from '@temporalio/client';
import {
  facultyOrchestratorWorkflowId, facultyOrchestratorWorkflowType, facultyWakeSignal, isFacultyOrchestratorRef,
  isFacultyWakeHint, type FacultyWakeHint,
} from './faculty-orchestrator.ts';
import type { facultyOrchestrator } from './faculty-orchestrator-workflow.ts';
import { isOpaqueUlid } from './ref.ts';

export interface FacultyWorkConfig {
  taskQueue: string;
}

function validateTaskQueue(taskQueue: string): void {
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(taskQueue)) throw new TypeError('Invalid Temporal task queue');
}

/**
 * Idempotent per-learner orchestrator startup: signalWithStart with USE_EXISTING
 * means repeated boots and every wake funnel into one running workflow.
 */
export async function startOrWakeFacultyOrchestrator(
  client: Client,
  orchestratorRef: string,
  wakeRef: string,
  config: FacultyWorkConfig,
  wakeHint?: FacultyWakeHint,
): Promise<string> {
  if (!isFacultyOrchestratorRef(orchestratorRef)) throw new TypeError('Invalid faculty orchestrator reference');
  if (!isOpaqueUlid(wakeRef)) throw new TypeError('Invalid faculty wake reference');
  if (wakeHint !== undefined && !isFacultyWakeHint(wakeHint)) throw new TypeError('Invalid faculty wake hint');
  validateTaskQueue(config.taskQueue);
  const workflowId = facultyOrchestratorWorkflowId(orchestratorRef);
  await client.workflow.signalWithStart<typeof facultyOrchestrator, [wakeRef: string, wakeHint?: FacultyWakeHint]>(facultyOrchestratorWorkflowType, {
    workflowId,
    taskQueue: config.taskQueue,
    args: [{ orchestratorRef }],
    signal: facultyWakeSignal,
    signalArgs: wakeHint === undefined ? [wakeRef] : [wakeRef, wakeHint],
    workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
    workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
  });
  return workflowId;
}

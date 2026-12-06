import { createHash } from 'node:crypto';
import { WorkflowExecutionAlreadyStartedError, type Client } from '@temporalio/client';
import { WorkflowIdConflictPolicy, WorkflowIdReusePolicy } from '@temporalio/common';
import { coordinatorWakeSignal, coordinatorWorkflowId, coordinatorWorkflowType, isCoordinatorRef } from './coordinator.ts';
import {
  facultyOrchestratorWorkflowId, facultyOrchestratorWorkflowType, facultyWakeSignal,
  isFacultyOrchestratorRef, isFacultyWakeHint, type FacultyWakeEventKind, type FacultyWakeHint,
} from './faculty-orchestrator.ts';
import { isTemporalLane, type TemporalLane } from './lanes.ts';
import { isOpaqueUlid, validateExecutionRef, validateTaskQueue } from './ref.ts';

export { resolveWorkflowBuildId, workflowBuildId } from './build-id.ts';
export type { CoordinatorDecision, CoordinatorRequest } from './coordinator.ts';
export {
  FACULTY_CHILD_JOB_KIND, FACULTY_WAKE_EVENT_KINDS, facultyOrchestratorWorkflowId,
  isFacultyWakeEventKind, isFacultyWakeHint,
  type FacultyCruiseDecision, type FacultyOrchestratorRequest, type FacultyWakeEventKind, type FacultyWakeHint,
} from './faculty-orchestrator.ts';
export {
  ACTIVITY_TURN_SAFETY_MARGIN_MS, createLanePreemptionController, DEFAULT_HEARTBEAT_STALL_TIMEOUT_MS,
  isTemporalLane, lanePolicy, laneTaskQueue, laneTurnTimeoutBudgetMs, PREEMPTED_REASON, routeSlotToLane,
  TEMPORAL_LANE_POLICIES, TEMPORAL_LANES, TEMPORAL_WORK_TIMEOUT_BUDGETS,
  type LanePreemptionController, type TemporalLane, type TemporalLaneName, type TemporalLanePolicy,
} from './lanes.ts';

export interface WorkConfig {
  taskQueue: string;
}

export type FacultyWorkConfig = WorkConfig;

type FacultyWakeHintInput = Omit<FacultyWakeHint, 'eventKind'> & {
  readonly eventKind?: FacultyWakeEventKind | (string & {});
};

export function capabilityTaskQueue(taskQueue: string, capability: string): string {
  validateTaskQueue(taskQueue);
  validateTaskQueue(capability);
  const name = taskQueue + '-' + capability;
  if (name.length <= 128) return name;
  return 'capability-' + createHash('sha256').update(JSON.stringify([taskQueue, capability])).digest('hex');
}

async function signalWithStartSingleton(
  client: Client,
  workflowType: string,
  workflowId: string,
  taskQueue: string,
  args: readonly unknown[],
  signal: string,
  signalArgs: readonly unknown[],
): Promise<string> {
  validateTaskQueue(taskQueue);
  await client.workflow.signalWithStart(workflowType, {
    workflowId,
    taskQueue,
    args: [...args],
    signal,
    signalArgs: [...signalArgs],
    workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
    workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
  });
  return workflowId;
}

export function startOrWakeCoordinator(
  client: Client,
  coordinatorRef: string,
  wakeRef: string,
  config: WorkConfig,
): Promise<string> {
  if (!isCoordinatorRef(coordinatorRef)) throw new TypeError('Invalid Temporal coordinator reference');
  if (!isOpaqueUlid(wakeRef)) throw new TypeError('Invalid Temporal wake reference');
  return signalWithStartSingleton(
    client, coordinatorWorkflowType, coordinatorWorkflowId(coordinatorRef),
    config.taskQueue, [{ coordinatorRef }], coordinatorWakeSignal, [wakeRef],
  );
}

/** Idempotent per-learner orchestrator startup: signalWithStart funnels repeated boots/wakes into one run. */
export function startOrWakeFacultyOrchestrator(
  client: Client,
  orchestratorRef: string,
  wakeRef: string,
  config: FacultyWorkConfig,
  wakeHint?: FacultyWakeHintInput,
): Promise<string> {
  if (!isFacultyOrchestratorRef(orchestratorRef)) throw new TypeError('Invalid faculty orchestrator reference');
  if (!isOpaqueUlid(wakeRef)) throw new TypeError('Invalid faculty wake reference');
  if (wakeHint !== undefined && !isFacultyWakeHint(wakeHint)) throw new TypeError('Invalid faculty wake hint');
  return signalWithStartSingleton(
    client, facultyOrchestratorWorkflowType, facultyOrchestratorWorkflowId(orchestratorRef),
    config.taskQueue, [{ orchestratorRef }], facultyWakeSignal,
    wakeHint === undefined ? [wakeRef] : [wakeRef, wakeHint],
  );
}

async function startWorkflowOnce(
  client: Client,
  workflowType: 'mangekyoWork' | 'mangekyoLaneWork',
  executionRef: string,
  args: readonly unknown[],
  config: WorkConfig,
): Promise<string> {
  validateExecutionRef(executionRef);
  validateTaskQueue(config.taskQueue);
  try {
    await client.workflow.start(workflowType, {
      args: [...args],
      taskQueue: config.taskQueue,
      workflowId: executionRef,
      workflowIdConflictPolicy: WorkflowIdConflictPolicy.FAIL,
      workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
    });
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
  }
  return executionRef;
}

export function startWork(client: Client, executionRef: string, config: WorkConfig): Promise<string> {
  return startWorkflowOnce(client, 'mangekyoWork', executionRef, [executionRef], config);
}

export function startLaneWork(
  client: Client,
  executionRef: string,
  lane: TemporalLane,
  config: WorkConfig,
): Promise<string> {
  if (!isTemporalLane(lane)) throw new TypeError('Invalid Temporal lane');
  return startWorkflowOnce(client, 'mangekyoLaneWork', executionRef, [executionRef, lane], config);
}

export async function describeWork(client: Client, executionRef: string) {
  validateExecutionRef(executionRef);
  const execution = await client.workflow.getHandle(executionRef).describe();
  return {
    workflowId: executionRef,
    runId: execution.runId,
    status: execution.status.name,
    taskQueue: execution.taskQueue,
    startTime: execution.startTime,
    closeTime: execution.closeTime,
    versioningInfo: execution.raw.workflowExecutionInfo?.versioningInfo,
    pendingActivities: execution.raw.pendingActivities?.map((activity) => ({
      activityId: activity.activityId,
      state: activity.state,
      attempt: activity.attempt,
      lastHeartbeatTime: activity.lastHeartbeatTime,
      lastWorkerIdentity: activity.lastWorkerIdentity,
    })),
  };
}

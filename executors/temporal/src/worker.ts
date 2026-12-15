import { setTimeout as delay } from 'node:timers/promises';
import type { Client } from '@temporalio/client';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Context } from '@temporalio/activity';
import type { VersioningBehavior } from '@temporalio/common';
import { bundleWorkflowCode, NativeConnection, Worker, type WorkerOptions } from '@temporalio/worker';
import {
  activeActivitySignal, opaqueApplicationFailure, opaqueCancelledFailure, reportActivityProgress,
  runWithActivityHeartbeat, withActivityProgressPulse,
} from './activity-heartbeat.ts';
import { resolveWorkflowBuildId, workflowBuildId } from './build-id.ts';
import { createCoordinatorActivity, type AdvanceCoordinator } from './coordinator-activity.ts';
import { createFacultyActivity, createFacultyChildActivity } from './faculty-activity.ts';
import { DEFAULT_HEARTBEAT_STALL_TIMEOUT_MS, lanePolicy, type TemporalLane } from './lanes.ts';
import { isValidTemporalIdentifier, validateExecutionRef } from './ref.ts';
import { classifiedWorkFailureTypes, type WorkFailureCause } from './work-failure.ts';

export { reportActivityProgress, resolveWorkflowBuildId, withActivityProgressPulse, workflowBuildId };
export type { AdvanceCoordinator } from './coordinator-activity.ts';
export type { AdvanceFaculty, RunFacultyChild } from './faculty-activity.ts';
export type { WorkFailureCause } from './work-failure.ts';

export interface WorkWorkerConfig {
  address: string;
  namespace: string;
  taskQueue: string;
  deploymentName: string;
  buildId: string;
  versioningBehavior?: VersioningBehavior;
  lane?: TemporalLane;
  heartbeatIntervalMs?: number;
  heartbeatStallTimeoutMs?: number;
  maxConcurrentActivityTaskExecutions?: number;
  onTerminalFailure: (executionRef: string, cause?: WorkFailureCause) => Promise<unknown>;
  isRemoteUnavailable?: (error: unknown) => boolean;
  advanceCoordinator?: AdvanceCoordinator;
}

export async function activateLocalDeployment(
  client: Client,
  config: Pick<WorkWorkerConfig, 'address' | 'namespace' | 'buildId'>,
  deploymentName: string,
) {
  if (!/^(localhost|127\.0\.0\.1|\[::1\]|temporal):\d+$/.test(config.address)) {
    throw new Error('自动激活构建仅限本机或单机 Compose 服务');
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await client.workflowService.setWorkerDeploymentCurrentVersion({
        namespace: config.namespace, deploymentName, buildId: config.buildId,
      });
      return;
    } catch (error) {
      if (attempt >= 59) throw error;
      await delay(500);
    }
  }
}

// The lease signal is the work abort source: heartbeat-timeout cancellation only reaches an activity
// through heartbeats, so the stall watchdog's local abort frees a stuck turn before the server retry.
export const workCancellationSignal = () => activeActivitySignal() ?? Context.current().cancellationSignal;
// Both work workflows validate the execution reference against the workflow ID.
export function currentWorkDelivery() {
  const { workflowExecution, attempt } = Context.current().info;
  if (!workflowExecution) throw new Error('Work activity requires a workflow execution');
  return { executionRef: workflowExecution.workflowId, attempt };
}
export type ExecuteWork = (executionRef: string) => Promise<unknown>;

async function runOpaqueActivity(
  execute: ExecuteWork, executionRef: string, type: string, isRemoteUnavailable?: WorkWorkerConfig['isRemoteUnavailable'],
): Promise<void> {
  try {
    validateExecutionRef(executionRef);
  } catch {
    console.error('[temporal] activity rejected:', 'InvalidExecutionRef');
    throw opaqueApplicationFailure('Invalid Temporal execution reference', 'InvalidExecutionRef', true);
  }
  try {
    await execute(executionRef);
  } catch (error) {
    if (Context.current().cancellationSignal.aborted) throw opaqueCancelledFailure('Work activity cancelled');
    const failureType = isRemoteUnavailable
      ? classifiedWorkFailureTypes[isRemoteUnavailable(error) ? 'remote-unavailable' : 'execution']
      : type;
    const rawCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
    const errorCode = rawCode && /^[A-Za-z0-9_.:-]{1,64}$/.test(rawCode) ? rawCode : error instanceof Error ? error.name : 'unknown';
    console.error('[temporal] activity failed:', failureType, errorCode);
    throw opaqueApplicationFailure('Work activity failed', failureType, false);
  }
}

const workflowsPath = fileURLToPath(new URL('./workflows.ts', import.meta.url));
let workflowBundle: ReturnType<typeof bundleWorkflowCode> | undefined;

function sharedWorkflowBundle() {
  return workflowBundle ??= bundleWorkflowCode({ workflowsPath }).catch(error => {
    workflowBundle = undefined;
    throw error;
  });
}

export async function createWorkWorker(
  executeWork: ExecuteWork, config: WorkWorkerConfig,
): Promise<{ worker: Worker; connection: NativeConnection }> {
  for (const value of [config.namespace, config.taskQueue, config.deploymentName, config.buildId]) {
    if (!isValidTemporalIdentifier(value)) throw new TypeError('Invalid Temporal worker configuration');
  }
  const policy = config.lane ? lanePolicy(config.lane) : undefined;
  const intervalMs = config.heartbeatIntervalMs ?? policy?.heartbeatIntervalMs ?? 3_000;
  const stallTimeoutMs = config.heartbeatStallTimeoutMs ?? policy?.heartbeatStallTimeoutMs ?? DEFAULT_HEARTBEAT_STALL_TIMEOUT_MS;
  const maxConcurrent = config.maxConcurrentActivityTaskExecutions ?? policy?.maxConcurrentActivities;
  const runHeartbeated = (executionRef: string): Promise<void> => {
    const { info, cancellationSignal } = Context.current();
    const scope = info.workflowExecution && `${info.workflowExecution.runId}:${info.activityId}`;
    return runWithActivityHeartbeat(
      () => runOpaqueActivity(executeWork, executionRef, 'WorkExecutionFailed', config.isRemoteUnavailable),
      {
        intervalMs, stallTimeoutMs, signal: cancellationSignal,
        ...(scope ? { attempt: { scope, number: info.attempt } } : {}),
      },
    );
  };
  const connection = await NativeConnection.connect({ address: config.address });
  try {
    const options: WorkerOptions = {
      connection, namespace: config.namespace, taskQueue: config.taskQueue,
      identity: `${config.deploymentName}.${config.buildId}:${process.pid}@${hostname()}`,
      workflowBundle: await sharedWorkflowBundle(),
      ...(maxConcurrent !== undefined ? { maxConcurrentActivityTaskExecutions: maxConcurrent } : {}),
      workerDeploymentOptions: {
        useWorkerVersioning: true,
        version: { deploymentName: config.deploymentName, buildId: config.buildId },
        defaultVersioningBehavior: config.versioningBehavior ?? (
          process.env.MANGEKYO_TEMPORAL_VERSIONING_BEHAVIOR === 'AUTO_UPGRADE' ? 'AUTO_UPGRADE' : 'PINNED'
        ),
      },
      activities: {
        executeWork: runHeartbeated, executeInteractiveFast: runHeartbeated,
        executeUserAsync: runHeartbeated, executeBgSpeculative: runHeartbeated,
        recordWorkFailure: (executionRef: string, cause?: WorkFailureCause) =>
          runOpaqueActivity(id => config.onTerminalFailure(id, cause), executionRef, 'WorkFailureRecordingFailed'),
        ...(config.advanceCoordinator === undefined ? {} : { advanceCoordinator: createCoordinatorActivity(config.advanceCoordinator) }),
        ...(config.advanceCoordinator?.faculty === undefined ? {} : {
          advanceFaculty: createFacultyActivity(config.advanceCoordinator.faculty.advance),
          runFacultyChild: createFacultyChildActivity(config.advanceCoordinator.faculty.runChild),
        }),
      },
    };
    return { worker: await Worker.create(options), connection };
  } catch (error) {
    await connection.close();
    throw error;
  }
}

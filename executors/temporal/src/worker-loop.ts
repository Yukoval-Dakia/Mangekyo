import { setTimeout as delay } from 'node:timers/promises';
import { Client, Connection } from '@temporalio/client';
import { capabilityTaskQueue, startLaneWork, startWork } from './index.ts';
import type { TemporalLane } from './lanes.ts';
import {
  activateLocalDeployment,
  createWorkWorker,
  resolveWorkflowBuildId,
  workCancellationSignal,
  type AdvanceCoordinator,
  type WorkFailureCause,
} from './worker.ts';

export const DEFAULT_SAFETY_SWEEP_MS = 30_000;

export type ManagedWorkerLane<RefT, RouteT> = {
  readonly queue: string;
  readonly route: RouteT | undefined;
  readonly lane?: TemporalLane;
  readonly maxConcurrentActivities?: number;
  readonly skipWorkRelay?: boolean;
  readonly isRemoteUnavailable?: (error: unknown) => boolean;
  readonly run: (ref: RefT, terminal: boolean, cause?: WorkFailureCause) => Promise<void>;
  readonly runDurableJob?: (executionRef: string, signal: AbortSignal) => Promise<void>;
  readonly failDurableJob?: (executionRef: string, cause?: WorkFailureCause) => Promise<void>;
};

export interface WakeSignal {
  notify(): void;
  wait(timeoutMs: number, signal: AbortSignal): Promise<'woken' | 'timeout' | 'aborted'>;
}

/** Coalescing event-driven wake primitive replacing fixed 500ms relay polling. */
export function createWakeSignal(): WakeSignal {
  let pending = false;
  const waiters = new Set<() => void>();

  return {
    notify() {
      if (waiters.size > 0) {
        for (const resolve of [...waiters]) resolve();
        waiters.clear();
      } else {
        pending = true;
      }
    },
    wait(timeoutMs: number, signal: AbortSignal): Promise<'woken' | 'timeout' | 'aborted'> {
      if (signal.aborted) return Promise.resolve('aborted');
      if (pending) {
        pending = false;
        return Promise.resolve('woken');
      }
      return new Promise<'woken' | 'timeout' | 'aborted'>(resolve => {
        let settled = false;
        const finish = (outcome: 'woken' | 'timeout' | 'aborted') => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          waiters.delete(onWake);
          signal.removeEventListener('abort', onAbort);
          resolve(outcome);
        };
        const onWake = () => finish('woken');
        const onAbort = () => finish('aborted');
        const timer = setTimeout(() => finish('timeout'), timeoutMs);
        timer.unref?.();
        waiters.add(onWake);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
}

type WorkerRound = {
  readonly connection: Connection;
  readonly client: Client;
  readonly relaying: Promise<void>;
  readonly runs: readonly Promise<void>[];
  readonly roundFailed: () => boolean;
  readonly workers: readonly {
    worker: { run(): Promise<void>; getState(): string; shutdown(): void };
    connection: { close(): Promise<void> };
  }[];
};

async function interruptibleDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  try {
    await delay(ms, undefined, { signal });
    return true;
  } catch {
    return false;
  }
}

async function closeRound(round: WorkerRound | undefined): Promise<void> {
  if (!round) return;
  for (const { worker } of round.workers) {
    if (worker.getState() === 'RUNNING') worker.shutdown();
  }
  await Promise.allSettled([...round.runs, round.relaying]);
  await Promise.allSettled(round.workers.map(({ connection }) => connection.close()));
  await round.connection.close().catch(() => {});
}

export async function runManagedTemporalWorkerLoop<RefT, RouteT>(options: {
  readonly workerConfig: { readonly address: string; readonly namespace: string; readonly buildId?: string };
  readonly activateLocalBuild: boolean;
  readonly lanes: readonly ManagedWorkerLane<RefT, RouteT>[];
  readonly advanceCoordinator: AdvanceCoordinator;
  readonly acknowledgeStartedWork: (id: string, route: RouteT | undefined) => Promise<RefT | null | undefined>;
  readonly relayPending: (
    dispatch: (ref: RefT, id: string) => Promise<void>,
    route: RouteT | undefined,
  ) => Promise<void>;
  readonly relayDurableJobs?: (
    dispatch: (executionRef: string, lane: TemporalLane) => Promise<void>,
    lane: TemporalLane,
  ) => Promise<void>;
  readonly subscribeWake?: (onWake: () => void) => () => void;
  readonly safetySweepMs?: number;
  readonly relayWake?: (client: Client, ref: RefT, id: string) => Promise<boolean>;
  readonly onStop: () => Promise<void>;
  readonly signal: AbortSignal;
}): Promise<void> {
  const { lanes, signal } = options;
  const safetySweepMs = Math.max(1_000, options.safetySweepMs ?? DEFAULT_SAFETY_SWEEP_MS);
  const workerConfig = {
    address: options.workerConfig.address,
    namespace: options.workerConfig.namespace,
    buildId: await resolveWorkflowBuildId(options.workerConfig.buildId),
  };
  let offlineLogged = false;
  let attempt = 0;
  const laneWakes = new Map<ManagedWorkerLane<RefT, RouteT>, WakeSignal>(lanes.map(lane => [lane, createWakeSignal()]));
  const notifyAllLanes = () => {
    for (const wake of laneWakes.values()) wake.notify();
  };
  const unsubscribeWake = options.subscribeWake?.(notifyAllLanes);

  const reconnectBackoff = (error: unknown, message: string) => {
    if (!offlineLogged) {
      if (error !== undefined) console.error(message, error instanceof Error ? error.name : 'error');
      else console.error(message);
      offlineLogged = true;
    }
    return interruptibleDelay(Math.min(30_000, 2_000 * 2 ** attempt++), signal);
  };

  async function startRound(): Promise<WorkerRound> {
    const connection = await Connection.connect({ address: workerConfig.address });
    const client = new Client({ connection, namespace: workerConfig.namespace });
    let failed = false;
    let workers;
    try {
      const settled = await Promise.allSettled(
        lanes.map(lane => {
          async function run(id: string, terminal = false, cause?: WorkFailureCause) {
            const ref = lane.skipWorkRelay ? null : await options.acknowledgeStartedWork(id, lane.route);
            if (ref) {
              await lane.run(ref, terminal, cause);
              return;
            }
            if (terminal) {
              if (lane.failDurableJob) await lane.failDurableJob(id, cause);
              return;
            }
            if (lane.runDurableJob) {
              await lane.runDurableJob(id, workCancellationSignal());
            }
          }
          return createWorkWorker(run, {
            ...workerConfig,
            taskQueue: lane.queue,
            deploymentName: lane.queue,
            ...(lane.lane ? { lane: lane.lane } : {}),
            ...(lane.maxConcurrentActivities !== undefined
              ? { maxConcurrentActivityTaskExecutions: lane.maxConcurrentActivities }
              : {}),
            ...(!lane.route && !lane.skipWorkRelay ? { advanceCoordinator: options.advanceCoordinator } : {}),
            onTerminalFailure: (id, cause) => run(id, true, cause),
            ...(lane.isRemoteUnavailable ? { isRemoteUnavailable: lane.isRemoteUnavailable } : {}),
          });
        }),
      );
      const rejected = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected');
      if (rejected) {
        await Promise.allSettled(
          settled.flatMap(item => item.status === 'fulfilled' ? [item.value.connection.close()] : []),
        );
        throw rejected.reason;
      }
      workers = settled.map(item => (item as PromiseFulfilledResult<Awaited<ReturnType<typeof createWorkWorker>>>).value);
    } catch (error) {
      await connection.close().catch(() => {});
      throw error;
    }
    const runs = workers.map(({ worker }) => worker.run());
    void Promise.all(runs).catch(error => {
      if (!signal.aborted) {
        failed = true;
        notifyAllLanes();
        console.error('Temporal Worker 中断，准备重连。', error instanceof Error ? error.name : 'error');
      }
    });
    if (options.activateLocalBuild) {
      try {
        await Promise.all(lanes.map(lane => activateLocalDeployment(client, workerConfig, lane.queue)));
      } catch (error) {
        failed = true;
        console.error('构建激活失败，准备重连。', error instanceof Error ? error.name : 'error');
      }
    }
    async function relay(lane: ManagedWorkerLane<RefT, RouteT>) {
      const wake = laneWakes.get(lane)!;
      let warned = false;
      while (!signal.aborted && !failed) {
        try {
          if (!lane.skipWorkRelay) {
            await options.relayPending(async (ref, id) => {
              if (!lane.route && options.relayWake && (await options.relayWake(client, ref, id))) return;
              if (lane.lane) await startLaneWork(client, id, lane.lane, { taskQueue: lane.queue });
              else await startWork(client, id, { taskQueue: lane.queue });
            }, lane.route);
          }
          if (lane.lane && lane.runDurableJob && options.relayDurableJobs) {
            await options.relayDurableJobs(async (executionRef, jobLane) => {
              await startLaneWork(client, executionRef, jobLane, { taskQueue: lane.queue });
            }, lane.lane);
          }
          warned = false;
        } catch {
          if (signal.aborted || failed) break;
          if (!warned) console.error('执行交接暂时不可用，待办已保留。');
          warned = true;
        }
        const outcome = await wake.wait(warned ? 2_500 : safetySweepMs, signal);
        if (outcome === 'aborted') break;
      }
    }
    notifyAllLanes();
    return {
      connection,
      client,
      workers,
      runs,
      relaying: Promise.all(lanes.map(relay)).then(() => undefined),
      roundFailed: () => failed,
    };
  }

  let round: WorkerRound | undefined;
  const aborted = new Promise<'aborted'>(resolve => {
    if (signal.aborted) resolve('aborted');
    else signal.addEventListener('abort', () => resolve('aborted'), { once: true });
  });
  try {
    while (!signal.aborted) {
      try {
        round = await startRound();
      } catch (error) {
        await closeRound(round);
        round = undefined;
        if (signal.aborted) break;
        if (!(await reconnectBackoff(error, 'Temporal 暂不可达，后台将持续重连；本地界面不受影响。'))) break;
        continue;
      }
      attempt = 0;
      offlineLogged = false;
      const outcome = await Promise.race([
        Promise.all(round.runs).then(
          () => 'stopped' as const,
          () => 'failed' as const,
        ),
        round.relaying.then(
          () => 'stopped' as const,
          () => 'stopped' as const,
        ),
        aborted,
      ]);
      const finished = round;
      round = undefined;
      await closeRound(finished);
      if (signal.aborted || outcome === 'aborted') break;
      if (outcome === 'failed' || finished.roundFailed()) {
        if (!(await reconnectBackoff(undefined, 'Temporal 连接中断，后台将持续重连。'))) break;
      } else {
        break;
      }
    }
  } finally {
    unsubscribeWake?.();
    await closeRound(round);
    await options.onStop();
  }
}

export { capabilityTaskQueue };

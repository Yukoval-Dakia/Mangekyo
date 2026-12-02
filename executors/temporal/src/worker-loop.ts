import { setTimeout as delay } from 'node:timers/promises';
import { Client, Connection } from '@temporalio/client';
import { capabilityTaskQueue, startWork } from './index.ts';
import { activateLocalDeployment, createWorkWorker, resolveWorkflowBuildId, type AdvanceCoordinator, type WorkFailureCause } from './worker.ts';

export type ManagedWorkerLane<RefT, RouteT> = {
  readonly queue: string;
  readonly route: RouteT | undefined;
  readonly isRemoteUnavailable?: (error: unknown) => boolean;
  readonly run: (ref: RefT, terminal: boolean, cause?: WorkFailureCause) => Promise<void>;
};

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
  readonly relayWake?: (client: Client, ref: RefT, id: string) => Promise<boolean>;
  readonly onStop: () => Promise<void>;
  readonly signal: AbortSignal;
}): Promise<void> {
  const { lanes, signal } = options;
  const workerConfig = {
    address: options.workerConfig.address,
    namespace: options.workerConfig.namespace,
    buildId: await resolveWorkflowBuildId(options.workerConfig.buildId),
  };
  let offlineLogged = false;
  let attempt = 0;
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
            const ref = await options.acknowledgeStartedWork(id, lane.route);
            if (ref) await lane.run(ref, terminal, cause);
          }
          return createWorkWorker(run, {
            ...workerConfig,
            taskQueue: lane.queue,
            deploymentName: lane.queue,
            ...(lane.route ? {} : { advanceCoordinator: options.advanceCoordinator }),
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
      let warned = false;
      while (!signal.aborted && !failed) {
        try {
          await options.relayPending(async (ref, id) => {
            if (!lane.route && options.relayWake && (await options.relayWake(client, ref, id))) return;
            await startWork(client, id, { taskQueue: lane.queue });
          }, lane.route);
          warned = false;
        } catch {
          if (signal.aborted || failed) break;
          if (!warned) console.error('执行交接暂时不可用，待办已保留。');
          warned = true;
        }
        if (!(await interruptibleDelay(warned ? 2500 : 500, signal))) break;
      }
    }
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
    await closeRound(round);
    await options.onStop();
  }
}

export { capabilityTaskQueue };

import { createRequire } from 'node:module';
import path from 'node:path';
import { ReleaseError } from './manifest.ts';
import { setTimeout as delay } from 'node:timers/promises';

export const PRODUCTION_LANES = ['correction-retest-v1', 'teaching-confirmed-v1', 'learning-tools-v1', 'external-block-v1', 'vision-ocr-v1'] as const;
/** The one long-lived execution a store owns; everything else on these queues drains within a slot's lifetime. */
// Existing standalone coordinators must replay and drain during the same handoff.
const coordinatorTypes = new Set(['facultyOrchestrator', 'mangekyoCoordinator']);
export type TemporalHandoff = { workflowId: string; runId: string; events: number }[];
export type TemporalControl = {
  readonly deployments: readonly string[];
  registered(buildId: string, timeoutMs?: number): Promise<{ ok: boolean; missing: string[] }>;
  current(): Promise<Record<string, string>>;
  setCurrent(buildId: string | Record<string, string>, previous: Record<string, string>): Promise<void>;
  pinnedCount(buildId: string): Promise<number>;
  /**
    * Forward hand-off, before the queue's current version moves: replay every running coordinator still pinned to
    * another build against the target bundle, and only when every replay passes let it follow the current version.
    * Pinned overrides are inherited by Continue-As-New while auto-upgrade is not, so this is what keeps a
    * long-lived coordinator from being left behind on the retiring build after every release.
    */
  handOff(workflowsPath: string): Promise<TemporalHandoff>;
};
type VersionSummary = { buildId?: string; deploymentVersion?: { buildId?: string }; drainageInfo?: { status?: string } };
type DeploymentInfo = { routingConfig?: unknown; versionSummaries?: VersionSummary[] | null };
type VersioningInfo = {
  behavior?: unknown; pinnedVersion?: string; version?: string; deploymentVersion?: { buildId?: string; deploymentName?: string } | null;
  versioningOverride?: { autoUpgrade?: boolean | null; behavior?: unknown } | null;
};
type RoutingConfig = { currentVersion?: string; currentVersionBuildID?: string; currentDeploymentVersion?: { buildId?: string } | null };

/** Temporal's protobuf enum is numeric at runtime (1 = PINNED); JSON views show the name. Accept both. */
const PINNED_BEHAVIORS: readonly unknown[] = [1, '1', 'PINNED', 'VERSIONING_BEHAVIOR_PINNED'];
export const isPinnedBehavior = (behavior: unknown) =>
  PINNED_BEHAVIORS.includes(behavior) || (typeof behavior === 'string' && behavior.toUpperCase().endsWith('_PINNED'));
const followsCurrent = (override: VersioningInfo['versioningOverride']) =>
  override?.autoUpgrade === true || override?.behavior === 2 || String(override?.behavior ?? '').toUpperCase().includes('AUTO_UPGRADE');
const unversioned = (build: string | undefined) => !build || build === '__unversioned__';
/** describe() raw payloads: current servers nest it under workflowExecutionInfo, older ones inline it. */
const versioningInfoOf = (described: unknown): unknown =>
  (described as { raw?: { workflowExecutionInfo?: { versioningInfo?: unknown } } } | null)?.raw?.workflowExecutionInfo?.versioningInfo
  ?? (described as { raw?: { versioningInfo?: unknown } } | null)?.raw?.versioningInfo;

const stripDeploymentPrefix = (raw: string | undefined, deploymentName?: string): string | undefined => {
  if (!raw) return undefined;
  if (deploymentName) {
    const prefix = deploymentName + '.';
    if (raw.startsWith(prefix)) return raw.slice(prefix.length);
  }
  const dot = raw.indexOf('.');
  return dot >= 0 ? raw.slice(dot + 1) : raw;
};

/** The build a running execution is still bound to, or null when it follows the current version. */
export const pinnedBuildOf = (info: unknown, deploymentName?: string): string | null => {
  const v = info as VersioningInfo | null | undefined;
  if (!v || !isPinnedBehavior(v.behavior) || followsCurrent(v.versioningOverride)) return null;
  const dep = deploymentName ?? v.deploymentVersion?.deploymentName;
  const build = v.deploymentVersion?.buildId
    ?? stripDeploymentPrefix(v.pinnedVersion, dep)
    ?? stripDeploymentPrefix(v.version, dep);
  return unversioned(build) ? null : build!;
};
/** A running execution needs the forward hand-off exactly when it is still bound to a build instead of following current. */
export const needsHandOff = (described: unknown, deploymentName?: string): boolean => pinnedBuildOf(versioningInfoOf(described), deploymentName) !== null;

/** `currentVersion` is `<deployment>.<buildId>` on current servers; older ones expose the bare `currentVersionBuildID`. */
export const currentBuildOf = (routingConfig: unknown, deploymentName: string): string => {
  const rc = routingConfig as RoutingConfig | null | undefined;
  if (rc?.currentVersionBuildID && !unversioned(rc.currentVersionBuildID)) return rc.currentVersionBuildID;
  if (rc?.currentDeploymentVersion?.buildId && !unversioned(rc.currentDeploymentVersion.buildId)) return rc.currentDeploymentVersion.buildId;
  const version = rc?.currentVersion ?? '';
  if (unversioned(version)) return '';
  const prefix = deploymentName + '.';
  return version.startsWith(prefix) ? version.slice(prefix.length) : '';
};

/** Talks only to the Temporal front-end; never touches PostgreSQL. */
export async function openTemporalControl(address: string, prefix: string, namespace = 'default'): Promise<TemporalControl> {
  const { Client, Connection } = await import('@temporalio/client');
  const connection = await Connection.connect({ address });
  const client = new Client({ connection, namespace });
  const describe = async (deploymentName: string) =>
    (await connection.workflowService.describeWorkerDeployment({ namespace, deploymentName })).workerDeploymentInfo as DeploymentInfo | undefined;
  const ocrDeployment = `${prefix}-ocr-v1`;
  const hasOcr = Boolean(process.env.MANGEKYO_MINERU_TOKEN?.trim()) || Boolean(await describe(ocrDeployment).catch(() => undefined));
  const deployments = [prefix, ...PRODUCTION_LANES.map(lane => `${prefix}-${lane}`), ...(hasOcr ? [ocrDeployment] : [])];
  const buildOf = (summary: VersionSummary) => summary.deploymentVersion?.buildId ?? summary.buildId ?? '';
  const runningCoordinators = async () => {
    const found: { workflowId: string; runId: string; taskQueue: string }[] = [];
    for await (const item of client.workflow.list({ query: 'ExecutionStatus = "Running"' })) {
      if (!coordinatorTypes.has(item.type) || !deployments.includes(item.taskQueue)) continue;
      const described = await client.workflow.getHandle(item.workflowId, item.runId).describe().catch(() => null);
      if (needsHandOff(described, item.taskQueue)) found.push({ workflowId: item.workflowId, runId: item.runId, taskQueue: item.taskQueue });
    }
    return found;
  };
  return {
    deployments,
    /** Workers register within seconds of starting; poll briefly instead of racing the worker's first poll. */
    async registered(buildId, timeoutMs = 20_000) {
      const deadline = Date.now() + timeoutMs;
      let missing: string[] = [];
      do {
        missing = [];
        for (const name of deployments) {
          const info = await describe(name).catch(() => undefined);
          if (!info?.versionSummaries?.some(summary => buildOf(summary) === buildId)) missing.push(name);
        }
        if (!missing.length) break;
        await delay(1000);
      } while (Date.now() < deadline);
      return { ok: missing.length === 0, missing };
    },
    async current() {
      const result: Record<string, string> = {};
      for (const name of deployments) result[name] = currentBuildOf((await describe(name).catch(() => undefined))?.routingConfig, name);
      return result;
    },
    async setCurrent(build, previous) {
      const done: string[] = [];
      try {
        for (const name of deployments) {
          const buildId = typeof build === 'string' ? build : build[name];
          if (buildId) await connection.workflowService.setWorkerDeploymentCurrentVersion({ namespace, deploymentName: name, buildId });
          done.push(name);
        }
      } catch (error) {
        await Promise.all(done.map(name => previous[name]
          ? connection.workflowService.setWorkerDeploymentCurrentVersion({ namespace, deploymentName: name, buildId: previous[name]! }).catch(() => undefined)
          : undefined));
        throw new ReleaseError('temporal_switch_failed', `Temporal 队列切换失败，已回拨：${String(error).slice(0, 200)}`);
      }
    },
    async pinnedCount(buildId) {
      // In-flight work = running executions still bound to this build. List items carry no versioningInfo on
      // current servers, so each of our executions is described; auto-upgrade runs never block retirement.
      let pinned = 0;
      for await (const item of client.workflow.list({ query: 'ExecutionStatus = "Running"' })) {
        if (!deployments.includes(item.taskQueue)) continue;
        const described = await client.workflow.getHandle(item.workflowId, item.runId).describe().catch(() => null);
        if (pinnedBuildOf(versioningInfoOf(described), item.taskQueue) === buildId) pinned += 1;
      }
      return pinned;
    },
    async handOff(workflowsPath) {
      const pinned = await runningCoordinators();
      if (!pinned.length) return [];
      // The target release's own worker SDK replays its own bundle; the running build is never asked to vouch for it.
      const { Worker } = createRequire(path.join(path.dirname(workflowsPath), '..', 'package.json'))('@temporalio/worker') as {
        Worker: { runReplayHistory(options: { workflowsPath: string }, history: unknown, workflowId: string): Promise<void> };
      };
      const replayed: (TemporalHandoff[number] & { taskQueue: string })[] = [];
      for (const run of pinned) {
        const history = await client.workflow.getHandle(run.workflowId, run.runId).fetchHistory();
        try { await Worker.runReplayHistory({ workflowsPath }, history, run.workflowId); }
        catch (error) {
          throw new ReleaseError('temporal_replay_failed', `新版无法接续正在运行的协调器（${run.workflowId}）：${String(error).slice(0, 200)}；已保留当前版本。`);
        }
        replayed.push({ ...run, events: history.events?.length ?? 0 });
      }
      // Every replay passed before the first override is written, so a failure above leaves nothing half-moved.
      for (const run of replayed) {
        await connection.workflowService.updateWorkflowExecutionOptions({
          namespace, workflowExecution: { workflowId: run.workflowId, runId: run.runId },
          workflowExecutionOptions: { versioningOverride: { autoUpgrade: true } }, updateMask: { paths: ['versioning_override'] },
        });
        const described = await client.workflow.getHandle(run.workflowId, run.runId).describe().catch(() => null);
        if (needsHandOff(described, run.taskQueue)) throw new ReleaseError('temporal_handoff_failed', `协调器（${run.workflowId}）未能改为跟随当前版本；已保留当前版本。`);
      }
      return replayed.map(({ workflowId, runId, events }) => ({ workflowId, runId, events }));
    },
  };
}

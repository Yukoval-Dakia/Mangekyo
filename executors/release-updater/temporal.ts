import { ReleaseError } from './manifest.ts';
import { setTimeout as delay } from 'node:timers/promises';

export const PRODUCTION_LANES = ['correction-retest-v1', 'teaching-confirmed-v1', 'learning-tools-v1', 'notion-block-v1', 'vision-ocr-v1'] as const;
export type TemporalControl = {
  readonly deployments: readonly string[];
  registered(buildId: string, timeoutMs?: number): Promise<{ ok: boolean; missing: string[] }>;
  current(): Promise<Record<string, string>>;
  setCurrent(buildId: string | Record<string, string>, previous: Record<string, string>): Promise<void>;
  pinnedCount(buildId: string): Promise<number>;
};
type VersionSummary = { buildId?: string; deploymentVersion?: { buildId?: string }; drainageInfo?: { status?: string } };
type DeploymentInfo = { routingConfig?: { currentVersionBuildID?: string }; versionSummaries?: VersionSummary[] | null };
type ExecutionInfo = { execution?: { workflowId?: string }; versioningInfo?: { behavior?: string; pinnedVersion?: string } };

/** Talks only to the Temporal front-end; never touches PostgreSQL. */
export async function openTemporalControl(address: string, prefix: string, namespace = 'default'): Promise<TemporalControl> {
  const { Client, Connection } = await import('@temporalio/client');
  const connection = await Connection.connect({ address });
  const client = new Client({ connection, namespace });
  const deployments = [prefix, ...PRODUCTION_LANES.map(lane => `${prefix}-${lane}`)];
  const describe = async (deploymentName: string) =>
    (await connection.workflowService.describeWorkerDeployment({ namespace, deploymentName })).workerDeploymentInfo as DeploymentInfo | undefined;
  const buildOf = (summary: VersionSummary) => summary.deploymentVersion?.buildId ?? summary.buildId ?? '';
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
      for (const name of deployments) result[name] = (await describe(name).catch(() => undefined))?.routingConfig?.currentVersionBuildID ?? '';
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
      // In-flight work = running executions still pinned to this build (auto-upgrade runs follow the current
      // version and never block retirement). Drainage status is deliberately not used: the dev server may
      // report DRAINING for a long time after the last run moved on.
      let pinned = 0;
      for await (const item of client.workflow.list({ query: 'ExecutionStatus = "Running"' })) {
        const info = item as unknown as ExecutionInfo;
        if (info.versioningInfo?.behavior === 'VERSIONING_BEHAVIOR_PINNED' &&
          deployments.some(name => info.versioningInfo?.pinnedVersion === `${name}.${buildId}`)) pinned += 1;
      }
      return pinned;
    },
  };
}

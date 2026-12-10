import {
  defaultReleaseStore, resolveRunningRelease, rollbackCompatibility, type ReleaseView, type RunningRelease,
} from './manifest.ts';
import { socketPath } from './state.ts';
import { udsRequest } from './uds-client.ts';

export type HttpError = (status: number, message: string, code?: string) => Error;
export type SystemReleaseRoutes = {
  /** Running build identity only; never touches PostgreSQL, so it keeps answering while the database is down. */
  identity(): Promise<RunningRelease>;
  version(): Promise<RunningRelease & { schemaVersion: number | null }>;
  updates(refresh: boolean): Promise<Record<string, unknown>>;
  apply(input: Record<string, unknown>): Promise<unknown>;
  rollback(input: Record<string, unknown>): Promise<unknown>;
};
const STATUS: Record<string, number> = {
  update_in_progress: 409, release_unverified: 422, not_an_upgrade: 409, invalid_request: 400,
  release_not_registered: 404, updater_unavailable: 503, updater_timeout: 503, daemon_running: 503,
  rollback_schema_incompatible: 409, rollback_schema_unknown: 409, schema_unknown: 409, schema_incompatible: 409,
  temporal_not_registered: 503, temporal_replay_failed: 409, temporal_handoff_failed: 409,
  base_image_upgrade_required: 422, release_meta_invalid: 422, assets_conflict: 422, assets_copy_mismatch: 422,
  assets_incomplete: 422, slot_start_failed: 422, slot_unhealthy: 422, release_feed_invalid: 422,
  release_download_failed: 422, registry_corrupt: 503,
};
export const httpStatusFor = (code: string) => STATUS[code] ?? 500;

/** Thin HTTP-facing adapter: reads files, talks to the local daemon over UDS, never touches PostgreSQL. */
export function openSystemRelease(input: { httpError: HttpError; schemaVersion: () => Promise<number | null>; store?: string }): SystemReleaseRoutes {
  const socket = socketPath(input.store ?? defaultReleaseStore());
  const identity = () => resolveRunningRelease();
  const version = async () => ({ ...(await identity()), schemaVersion: await input.schemaVersion() });
  const fail = (response: { code: string; message: string }) => { throw input.httpError(httpStatusFor(response.code), response.message, response.code); };
  const command = async (op: 'apply' | 'rollback', body: Record<string, unknown>) => {
    const response = await udsRequest(socket, { op, ...body }, 15_000);
    if (!response.ok) fail(response);
    return response;
  };
  return {
    identity,
    version,
    async updates(refresh) {
      const [current, daemon] = await Promise.all([version(), udsRequest(socket, { op: refresh ? 'check' : 'status' }, refresh ? 90_000 : 8_000)]);
      const base = { current, daemon: daemon.ok ? 'available' : 'unavailable', managementMode: daemon.ok ? 'managed' : 'readonly', authority: daemon.ok && typeof daemon.authority === 'string' ? daemon.authority : null };
      if (!daemon.ok) return { ...base, state: null, available: null, rejected: null, history: [], daemonCode: daemon.code };
      const registry = (daemon.registry ?? {}) as { releases?: unknown[]; previousReleaseId?: string | null; activeReleaseId?: string | null };
      const state = (daemon.state ?? null) as { available?: unknown; rejected?: unknown } | null;
      // The daemon never reads PostgreSQL; the running build reports the live schema, so compatibility is decided here.
      const target = (daemon.rollback ?? null) as { targetReleaseId: string | null; version: string | null; maxSchemaVersion: number | null; source: string | null } | null;
      const rollback = target?.targetReleaseId
        ? { targetReleaseId: target.targetReleaseId, version: target.version, maxSchemaVersion: target.maxSchemaVersion, source: target.source, currentSchemaVersion: current.schemaVersion,
          ...rollbackCompatibility({ releaseId: target.targetReleaseId, version: target.version ?? '?', maxSchemaVersion: target.maxSchemaVersion }, current.schemaVersion) }
        : { targetReleaseId: null, version: null, maxSchemaVersion: null, source: null, currentSchemaVersion: current.schemaVersion, compatible: false, code: null, message: null };
      return { ...base, state, available: daemon.available ?? state?.available ?? null, rejected: daemon.rejected ?? state?.rejected ?? null,
        history: registry.releases ?? [], previousReleaseId: registry.previousReleaseId ?? null, activeReleaseId: registry.activeReleaseId ?? null, rollback };
    },
    apply: body => command('apply', body),
    rollback: body => command('rollback', body),
  };
}

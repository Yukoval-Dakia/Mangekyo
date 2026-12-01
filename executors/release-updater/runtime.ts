import { defaultReleaseStore, resolveRunningRelease, type ReleaseView } from './manifest.ts';
import { socketPath } from './state.ts';
import { udsRequest } from './uds-client.ts';

export type HttpError = (status: number, message: string, code?: string) => Error;
export type SystemReleaseRoutes = {
  version(): Promise<ReleaseView & { schemaVersion: number | null; managementMode: string }>;
  updates(refresh: boolean): Promise<Record<string, unknown>>;
  apply(input: Record<string, unknown>): Promise<unknown>;
  rollback(input: Record<string, unknown>): Promise<unknown>;
};
const STATUS: Record<string, number> = {
  update_in_progress: 409, release_unverified: 422, not_an_upgrade: 409, invalid_request: 400,
  release_not_registered: 404, updater_unavailable: 503, updater_timeout: 503, daemon_running: 503,
};
export const httpStatusFor = (code: string) => STATUS[code] ?? 500;

/** Thin HTTP-facing adapter: reads files, talks to the local daemon over UDS, never touches PostgreSQL. */
export function openSystemRelease(input: { httpError: HttpError; schemaVersion: () => Promise<number | null>; store?: string }): SystemReleaseRoutes {
  const socket = socketPath(input.store ?? defaultReleaseStore());
  const version = async () => {
    const running = await resolveRunningRelease();
    return { ...running, schemaVersion: await input.schemaVersion(), managementMode: running.managementMode };
  };
  const fail = (response: { code: string; message: string }) => { throw input.httpError(httpStatusFor(response.code), response.message, response.code); };
  const command = async (op: 'apply' | 'rollback', body: Record<string, unknown>) => {
    const response = await udsRequest(socket, { op, ...body }, 15_000);
    if (!response.ok) fail(response);
    return response;
  };
  return {
    version,
    async updates(refresh) {
      const [current, daemon] = await Promise.all([version(), udsRequest(socket, { op: refresh ? 'check' : 'status' }, refresh ? 90_000 : 8_000)]);
      const base = { current, daemon: daemon.ok ? 'available' : 'unavailable', managementMode: daemon.ok ? 'managed' : 'readonly' };
      if (!daemon.ok) return { ...base, state: null, available: null, rejected: null, history: [], daemonCode: daemon.code };
      const registry = (daemon.registry ?? {}) as { releases?: unknown[]; previousReleaseId?: string | null; activeReleaseId?: string | null };
      const state = (daemon.state ?? null) as { available?: unknown; rejected?: unknown } | null;
      return { ...base, state, available: daemon.available ?? state?.available ?? null, rejected: daemon.rejected ?? state?.rejected ?? null,
        history: registry.releases ?? [], previousReleaseId: registry.previousReleaseId ?? null, activeReleaseId: registry.activeReleaseId ?? null };
    },
    apply: body => command('apply', body),
    rollback: body => command('rollback', body),
  };
}

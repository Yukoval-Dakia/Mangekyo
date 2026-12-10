import { readLatestSchemaMigration, type Db } from '@mangekyo/kernel/host-api';
import { resolveRunningRelease, type RunningRelease } from '../../../ops/release-updater/manifest.ts';
import type { RoutePack } from './context.ts';
import { sendHttpJson } from './http-kit.ts';

export type SystemHealthReport = {
  readonly ok: boolean;
  readonly status: 'ok' | 'failing';
  readonly identity: RunningRelease;
  readonly schema: {
    readonly applied: number | null;
    readonly compatible: boolean;
    readonly checkedAt: string;
    readonly error?: string;
  };
  /** Present only when the caller asked for a live database ping (`?db=1`). */
  readonly database?: {
    readonly ping: 'ok' | 'failed';
    readonly latencyMs?: number;
    readonly error?: string;
  };
  readonly reason?: { readonly code: string; readonly message: string };
  readonly checkedAt: string;
  readonly cached: boolean;
};

export type SystemHealth = {
  read(options?: { readonly pingDb?: boolean; readonly fresh?: boolean }): Promise<SystemHealthReport>;
};

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Probe authority for deploy health checks: identity + installed schema + migration compatibility.
 * Only a fully healthy report is cached for a short TTL; every failing probe is retried on the next
 * request so a recovered database can never be hidden behind a cached null.
 */
export function createSystemHealth(input: {
  readonly identity: () => Promise<RunningRelease>;
  readonly readSchemaVersion: () => Promise<number | null>;
  readonly checkSchemaCompatibility: () => Promise<void>;
  readonly ttlMs?: number;
  readonly now?: () => number;
}): SystemHealth {
  const now = input.now ?? Date.now;
  const ttlMs = input.ttlMs ?? 3_000;
  const cache = new Map<string, { at: number; report: SystemHealthReport }>();
  const inflight = new Map<string, Promise<SystemHealthReport>>();

  const probe = async (pingDb: boolean): Promise<SystemHealthReport> => {
    const identity = await input.identity();
    const checkedAt = new Date(now()).toISOString();
    const startedAt = now();
    let applied: number | null;
    try {
      applied = await input.readSchemaVersion();
    } catch (error) {
      const message = errorMessage(error);
      return {
        ok: false, status: 'failing', identity,
        schema: { applied: null, compatible: false, checkedAt, error: message },
        ...(pingDb ? { database: { ping: 'failed' as const, error: message } } : {}),
        reason: { code: 'schema_unreadable', message }, checkedAt, cached: false,
      };
    }
    const database = pingDb ? { ping: 'ok' as const, latencyMs: Math.max(0, now() - startedAt) } : undefined;
    try {
      await input.checkSchemaCompatibility();
    } catch (error) {
      const message = errorMessage(error);
      return {
        ok: false, status: 'failing', identity,
        schema: { applied, compatible: false, checkedAt, error: message },
        ...(database ? { database } : {}),
        reason: { code: 'schema_incompatible', message }, checkedAt, cached: false,
      };
    }
    return {
      ok: true, status: 'ok', identity,
      schema: { applied, compatible: true, checkedAt },
      ...(database ? { database } : {}), checkedAt, cached: false,
    };
  };

  const read = async (options: { readonly pingDb?: boolean; readonly fresh?: boolean } = {}) => {
    const pingDb = options.pingDb === true;
    const key = pingDb ? 'database' : 'schema';
    const cached = cache.get(key);
    if (!options.fresh && cached && now() - cached.at < ttlMs) return { ...cached.report, cached: true };
    let pending = inflight.get(key);
    if (!pending) {
      pending = probe(pingDb)
        .then(report => {
          if (report.ok) cache.set(key, { at: now(), report });
          else cache.clear();
          return report;
        })
        .finally(() => { inflight.delete(key); });
      inflight.set(key, pending);
    }
    const report = await pending;
    return { ...report, cached: false };
  };

  return { read };
}

export function systemHealthRoutePack(db: Db, checkSchemaCompatibility: () => Promise<void>): RoutePack {
  const health = createSystemHealth({
    identity: resolveRunningRelease,
    readSchemaVersion: () => readLatestSchemaMigration(db),
    checkSchemaCompatibility,
  });
  return kit => {
    kit.raw('GET', '/api/system/health', async (_req, res, _params, url) => {
      const report = await health.read({
        pingDb: url.searchParams.get('db') === '1',
        fresh: url.searchParams.get('fresh') === '1',
      });
      sendHttpJson(res, report.ok ? 200 : 503, report);
    });
  };
}

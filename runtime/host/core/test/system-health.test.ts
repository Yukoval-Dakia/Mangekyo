import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '@mangekyo/kernel/host-api';
import { createStudioRouteKit } from '../endpoint-kit.ts';
import { createLocalSpaHttpServer } from '../http-kit.ts';
import { systemHealthRoutePack, createSystemHealth } from '../system-health.ts';
import { systemReleaseRoutePack } from '../system-release.ts';

const identity = {
  releaseId: '9.9.9+0123456', commitSha: '0123456789abcdef0123456789abcdef01234567', version: '9.9.9',
  channel: 'stable', codename: 'test', title: 'test', highlights: [], fixes: [], builtAt: null,
  minSchemaVersion: 1, managementMode: 'readonly' as const, source: 'meta' as const,
};

describe('system health probe caching', () => {
  it('caches only healthy reports for the TTL and retries failures immediately', async () => {
    let clock = 1_000;
    let healthy = true;
    const probe = createSystemHealth({
      identity: async () => identity,
      readSchemaVersion: async () => 7,
      checkSchemaCompatibility: async () => { if (!healthy) throw new Error('schema behind'); },
      ttlMs: 3_000, now: () => clock,
    });
    const first = await probe.read();
    expect(first).toMatchObject({ ok: true, status: 'ok', cached: false, schema: { applied: 7, compatible: true } });
    clock += 1_000;
    expect(await probe.read()).toMatchObject({ ok: true, cached: true });
    healthy = false;
    clock += 10_000;
    const failed = await probe.read();
    expect(failed).toMatchObject({ ok: false, status: 'failing', cached: false, reason: { code: 'schema_incompatible' } });
    // A failure is never cached: the very next request retries and sees the recovery.
    healthy = true;
    expect(await probe.read()).toMatchObject({ ok: true, cached: false });
  });

  it('reports an unreadable schema and an optional database ping without hiding either behind a cache', async () => {
    let readable = true;
    const probe = createSystemHealth({
      identity: async () => identity,
      readSchemaVersion: async () => { if (!readable) throw new Error('connect ECONNREFUSED'); return 12; },
      checkSchemaCompatibility: async () => undefined,
      ttlMs: 3_000,
    });
    expect((await probe.read({ pingDb: true })).database).toMatchObject({ ping: 'ok' });
    readable = false;
    const failed = await probe.read({ pingDb: true, fresh: true });
    expect(failed).toMatchObject({ ok: false, reason: { code: 'schema_unreadable' }, database: { ping: 'failed' }, schema: { applied: null } });
    readable = true;
    expect(await probe.read({ pingDb: true })).toMatchObject({ ok: true, cached: false, database: { ping: 'ok' } });
  });
});

describe('system release routes', () => {
  const dirs: string[] = [];
  const previous = { releaseDir: process.env.MANGEKYO_RELEASE_DIR, commit: process.env.MANGEKYO_COMMIT_SHA };
  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), 'mk-health-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'release-meta.json'), JSON.stringify({
      schemaVersion: 1, version: '9.9.9', codename: 'test', channel: 'stable', minSchemaVersion: 1,
      title: 'test', highlights: [], fixes: [],
    }));
    process.env.MANGEKYO_RELEASE_DIR = dir;
    process.env.MANGEKYO_COMMIT_SHA = '0123456789abcdef0123456789abcdef01234567';
  });
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
    if (previous.releaseDir === undefined) delete process.env.MANGEKYO_RELEASE_DIR;
    else process.env.MANGEKYO_RELEASE_DIR = previous.releaseDir;
    if (previous.commit === undefined) delete process.env.MANGEKYO_COMMIT_SHA;
    else process.env.MANGEKYO_COMMIT_SHA = previous.commit;
  });

  it('keeps /api/system/version identity-only and serves the full report on /api/system/health', async () => {
    let dbFails = false;
    let compatible = true;
    const db = {
      query: async () => {
        if (dbFails) throw new Error('connect ECONNREFUSED');
        return { rows: [{ version: 12 }], rowCount: 1 };
      },
    } as unknown as Db;
    const kit = createStudioRouteKit([]);
    systemReleaseRoutePack(db)(kit);
    systemHealthRoutePack(db, async () => { if (!compatible) throw new Error('schema behind'); })(kit);
    const port = await new Promise<number>((resolve, reject) => {
      const probe = createNetServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const assigned = (probe.address() as { port: number }).port;
        probe.close(() => resolve(assigned));
      });
    });
    const dist = dirs[0]!;
    mkdirSync(join(dist, 'assets'));
    writeFileSync(join(dist, 'index.html'), '<!doctype html><html><body>SPA</body></html>');
    const server = createLocalSpaHttpServer({
      port, allowedHostsEnv: '', webDistRoot: dist, spaPages: new Set(['/']), spaPageRegex: /^\/today$/, routes: kit.routes,
      makeError: (status, message) => Object.assign(new Error(message), { status }),
      isExpectedRequestError: () => undefined,
    });
    await new Promise<void>(done => server.listen(port, '127.0.0.1', done));
    try {
      const get = (path: string) => new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
        const req = request({ hostname: '127.0.0.1', port, path, headers: { host: `127.0.0.1:${port}` } }, res => {
          const chunks: Buffer[] = [];
          res.on('data', chunk => chunks.push(chunk as Buffer));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> }));
        });
        req.on('error', reject);
        req.end();
      });
      const version = await get('/api/system/version');
      expect(version.status).toBe(200);
      expect(version.body).toMatchObject({ version: '9.9.9', codename: 'test' });
      expect('schemaVersion' in version.body).toBe(false);

      const healthy = await get('/api/system/health');
      expect(healthy.status).toBe(200);
      expect(healthy.body).toMatchObject({ ok: true, status: 'ok', identity: { version: '9.9.9' }, schema: { applied: 12, compatible: true } });
      expect('database' in healthy.body).toBe(false);
      expect(await get('/api/system/health')).toMatchObject({ status: 200, body: { cached: true } });
      expect(await get('/api/system/health?db=1')).toMatchObject({ status: 200, body: { cached: false, database: { ping: 'ok' } } });

      compatible = false;
      const incompatible = await get('/api/system/health?fresh=1');
      expect(incompatible.status).toBe(503);
      expect(incompatible.body).toMatchObject({ ok: false, reason: { code: 'schema_incompatible' }, schema: { applied: 12, compatible: false } });
      compatible = true;
      expect(await get('/api/system/health')).toMatchObject({ status: 200, body: { cached: false } });

      dbFails = true;
      const unreadable = await get('/api/system/health?db=1&fresh=1');
      expect(unreadable.status).toBe(503);
      expect(unreadable.body).toMatchObject({ ok: false, reason: { code: 'schema_unreadable' }, database: { ping: 'failed' } });
      dbFails = false;
      expect(await get('/api/system/health')).toMatchObject({ status: 200, body: { ok: true } });
    } finally {
      await new Promise<void>(done => server.close(() => done()));
    }
  });
});

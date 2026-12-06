import { expect, it } from 'vitest';
import { mkdir, mkdtemp, symlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildAssetsBridge } from './assets-bridge.ts';
import { createDaemon, resolveRegisteredTarget } from './daemon.ts';
import { fakeRelease, K1_SHA } from './fixtures/release.ts';
import { emptyRegistry, readRegistry, readUpdateState, writeRegistry, writeUpdateState, type Registry } from './state.ts';
import type { SlotAdapter } from './slot-manager.ts';
import { udsRequest } from './uds-client.ts';
import { listenUds } from './uds-server.ts';

async function registered() {
  const release = await fakeRelease(), store = await mkdtemp(path.join(tmpdir(), 'mk-reg-'));
  const entry = { releaseId: release.manifest.releaseId, commitSha: K1_SHA, version: '0.12.0', channel: 'stable', builtAt: new Date().toISOString(),
    title: 't', managementMode: 'managed' as const, manifestPath: 'x', verification: release.manifest.verification, temporalBuildId: 'dev-test' };
  return { release, store, registry: { ...emptyRegistry(), activeReleaseId: release.manifest.releaseId, releases: { [release.manifest.releaseId]: entry } } };
}

it('resolveTarget accepts only a registered, well-formed releaseId that matches its manifest', async () => {
  const { release, store, registry } = await registered();
  // the release directory is reachable only through <store>/releases/<sha>
  await mkdir(path.join(store, 'releases'), { recursive: true });
  await symlink(release.dir, path.join(store, 'releases', K1_SHA), 'dir');
  const ok = await resolveRegisteredTarget(store, registry, release.manifest.releaseId);
  expect(ok).toMatchObject({ releaseId: release.manifest.releaseId, commitSha: K1_SHA, slot: 'a', port: 4336 });
  for (const bad of ['foo/../' + release.manifest.releaseId, 'x"\n#/../' + release.manifest.releaseId, '../' + K1_SHA, '0.12.0+584C0DC']) {
    await expect(resolveRegisteredTarget(store, registry, bad)).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(buildAssetsBridge({ store, targetReleaseId: bad, targetDist: release.dist, activeDist: null })).rejects.toMatchObject({ code: 'invalid_request' });
  }
  await expect(resolveRegisteredTarget(store, registry, '0.12.0+deadbee')).rejects.toMatchObject({ code: 'release_not_registered' });
  const mismatched: Registry = { ...registry, releases: { '0.13.0+584c0dc': { ...registry.releases[release.manifest.releaseId]!, releaseId: '0.13.0+584c0dc' } } };
  await expect(resolveRegisteredTarget(store, mismatched, '0.13.0+584c0dc')).rejects.toMatchObject({ code: 'release_unverified' });
});

it('uds server refuses an oversized line without affecting the next request', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mk-uds-')), socket = path.join(dir, 'updater.sock');
  const server = await listenUds(socket, async request => ({ ok: true, echo: request.op }));
  try {
    expect(await udsRequest(socket, { op: 'ping' })).toMatchObject({ ok: true, echo: 'ping' });
    expect(await udsRequest(socket, { op: 'x', big: 'a'.repeat(70 * 1024) })).toMatchObject({ ok: false, code: 'invalid_request' });
    expect(await udsRequest(socket, { op: 'ping' })).toMatchObject({ ok: true, echo: 'ping' });
  } finally { await new Promise<void>(done => server.close(() => done())); }
});

/** The active slot only has to answer what the updater asks it: which schema the database has reached. */
async function servingSchema(releaseId: string, schemaVersion: number) {
  const server = createServer((request, response) => {
    if (request.url !== '/api/system/version') { response.statusCode = 404; response.end(); return; }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ releaseId, commitSha: K1_SHA, version: releaseId.split('+')[0], schemaVersion }));
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return { port: (server.address() as { port: number }).port, close: () => new Promise<void>(done => server.close(() => done())) };
}

it('rollback is refused before any slot starts when the database schema outruns the target build', async () => {
  const active = await fakeRelease(), previous = await fakeRelease({ version: '0.12.1', maxSchemaVersion: 19 });
  const store = await mkdtemp(path.join(tmpdir(), 'mk-rollback-'));
  await mkdir(path.join(store, 'releases'), { recursive: true });
  await symlink(active.dir, path.join(store, 'releases', K1_SHA), 'dir');
  const previousSha = '405381389b7a55539eb282c4436c04ec92450e59';
  previous.manifest.commitSha = previousSha;
  previous.manifest.releaseId = `0.12.1+${previousSha.slice(0, 7)}`;
  await previous.write();
  await symlink(previous.dir, path.join(store, 'releases', previousSha), 'dir');
  const entry = (releaseId: string, commitSha: string, version: string) => ({ releaseId, commitSha, version, channel: 'stable', builtAt: new Date().toISOString(),
    title: 't', managementMode: 'managed' as const, manifestPath: 'x', verification: { status: 'verified', verifiedAt: new Date().toISOString(), gates: {} }, temporalBuildId: 'dev-test' });
  const registry: Registry = { ...emptyRegistry(), activeSlot: 'a', activeReleaseId: active.manifest.releaseId, previousReleaseId: previous.manifest.releaseId,
    slots: { a: { releaseId: active.manifest.releaseId, webPort: 0, state: 'active' }, b: { releaseId: null, webPort: 4337, state: 'empty' } },
    releases: { [active.manifest.releaseId]: entry(active.manifest.releaseId, K1_SHA, '0.12.0'), [previous.manifest.releaseId]: entry(previous.manifest.releaseId, previousSha, '0.12.1') } };
  const started: string[] = [];
  const adapter: SlotAdapter = { start: async input => { started.push(`${input.slot}/${input.role}`); throw new Error('sentinel-stop'); }, stop: async () => undefined };
  for (const [schema, expected] of [[22, 'rollback_schema_incompatible'], [19, null]] as const) {
    const served = await servingSchema(active.manifest.releaseId, schema);
    registry.slots.a.webPort = served.port;
    await writeRegistry(store, registry);
    const daemon = createDaemon({ store, origin: 'http://127.0.0.1:4317', caddyAdmin: '127.0.0.1:4332', adapter, temporal: null, retireDelayMs: 10, healthTimeoutMs: 500 });
    const status = await daemon.handler({ op: 'status' });
    expect(status.rollback).toMatchObject({ targetReleaseId: previous.manifest.releaseId, maxSchemaVersion: 19, source: 'manifest' });
    const attempt = daemon.handler({ op: 'rollback', targetReleaseId: previous.manifest.releaseId, requestId: `rollback-test-${schema}` });
    if (expected) {
      await expect(attempt).rejects.toMatchObject({ code: expected, message: expect.stringContaining('备份恢复流程') });
      expect(started).toEqual([]);
      expect(await readUpdateState(store)).toMatchObject({ status: 'failed', lastError: { code: expected } });
    } else {
      // same schema: the guard steps aside and the pipeline reaches slot staging (stopped here by the sentinel adapter)
      await expect(attempt).resolves.toMatchObject({ ok: true, accepted: true });
      for (let i = 0; i < 40 && !started.length; i++) await delay(50);
      expect(started.length).toBeGreaterThan(0);
      for (let i = 0; i < 40; i++) { if ((await readUpdateState(store)).status === 'failed') break; await delay(50); }
      expect(await readUpdateState(store)).toMatchObject({ status: 'failed', lastError: { message: expect.stringContaining('sentinel-stop') } });
    }
    await served.close();
  }
});

it('recover handles target-live, active-live rollback, and mismatch; begin checks idempotent op/target', async () => {
  const { release, store, registry } = await registered(), targetId = '0.13.0+4053813';
  Object.assign(registry, { activeSlot: 'a', slots: { a: { releaseId: release.manifest.releaseId, webPort: 4336, state: 'active' }, b: { releaseId: targetId, webPort: 4337, state: 'starting' } } });
  registry.releases[targetId] = { ...registry.releases[release.manifest.releaseId]!, releaseId: targetId, version: '0.13.0', commitSha: '405381389b7a55539eb282c4436c04ec92450e59' };
  await writeRegistry(store, registry);
  let liveId = release.manifest.releaseId;
  const srv = createServer((_, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ releaseId: liveId })); });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  const stopped: string[] = [], restored: unknown[] = [];
  const daemon = createDaemon({ store, origin: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, caddyAdmin: '127.0.0.1:4332',
    adapter: { start: async () => { throw new Error('no'); }, stop: async p => { stopped.push(`${p.slot}/${p.role}`); } },
    temporal: { deployments: [], registered: async () => ({ ok: true, missing: [] }), current: async () => ({}), setCurrent: async b => { restored.push(b); }, pinnedCount: async () => 0, handOff: async () => [] } });
  try {
    await writeUpdateState(store, { status: 'switching', targetReleaseId: targetId, temporalSwitched: true, gates: { temporal: { q: 'old' } }, lastRequest: { id: 'req-12345678', op: 'apply', releaseId: targetId, at: new Date().toISOString() } });
    await expect(daemon.handler({ op: 'rollback', targetReleaseId: targetId, requestId: 'req-12345678' })).rejects.toMatchObject({ code: 'invalid_request' });
    await daemon.recover(); expect([(await readUpdateState(store)).status, stopped, restored]).toEqual(['rolled_back', ['b/web', 'b/worker'], [{ q: 'old' }]]);
    liveId = targetId; await writeUpdateState(store, { status: 'switching', targetReleaseId: targetId }); await daemon.recover();
    expect([(await readUpdateState(store)).status, (await readRegistry(store)).activeReleaseId]).toEqual(['ready_to_reload', targetId]);
    liveId = '0.99.0+aaaaaaa'; await writeUpdateState(store, { status: 'switching', targetReleaseId: targetId }); await daemon.recover();
    expect((await readUpdateState(store)).status).toBe('failed');
  } finally { await new Promise<void>(r => srv.close(() => r())); }
});

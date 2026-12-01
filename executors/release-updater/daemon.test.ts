import { expect, it } from 'vitest';
import { mkdir, mkdtemp, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildAssetsBridge } from './assets-bridge.ts';
import { resolveRegisteredTarget } from './daemon.ts';
import { fakeRelease, K1_SHA } from './fixtures/release.ts';
import { emptyRegistry, type Registry } from './state.ts';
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

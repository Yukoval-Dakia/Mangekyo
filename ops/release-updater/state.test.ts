import { expect, it } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildAssetsBridge } from './assets-bridge.ts';
import { emptyRegistry, LockBusy, acquireLock, readRegistry, readUpdateState, reconcileImageAuthority, writeRegistry, writeUpdateState } from './state.ts';

async function distWith(name: string, body: string, extra: Record<string, string> = {}) {
  const dist = await mkdtemp(path.join(tmpdir(), 'mk-dist-'));
  await mkdir(path.join(dist, 'assets'));
  await writeFile(path.join(dist, 'index.html'), `<script src="/assets/${name}"></script>`);
  await writeFile(path.join(dist, 'assets', name), body);
  for (const [file, content] of Object.entries(extra)) await writeFile(path.join(dist, 'assets', file), content);
  return dist;
}

it('exclusive lock blocks a live holder, reclaims a dead one, and state is atomic', async () => {
  const store = await mkdtemp(path.join(tmpdir(), 'mk-store-'));
  const release = await acquireLock(store);
  await expect(acquireLock(store)).rejects.toBeInstanceOf(LockBusy);
  await release();
  await writeFile(path.join(store, 'updater.lock'), '99999999');
  const reclaimed = await acquireLock(store);
  expect(await readFile(path.join(store, 'updater.lock'), 'utf8')).toBe(String(process.pid));
  await reclaimed();
  expect((await readUpdateState(store)).status).toBe('idle');
  const state = await writeUpdateState(store, { status: 'staging', targetReleaseId: '0.12.0+584c0dc' });
  expect(state.history.at(-1)).toMatchObject({ status: 'staging' });
  expect((await readUpdateState(store)).retirePending).toBeNull();
  expect((await readRegistry(store)).activeSlot).toBe('b');
  await writeRegistry(store, { ...(await readRegistry(store)), activeReleaseId: 'x' });
  expect((await readRegistry(store)).activeReleaseId).toBe('x');
});

it('quarantines a corrupt registry instead of silently treating it as empty', async () => {
  const store = await mkdtemp(path.join(tmpdir(), 'mk-corrupt-'));
  const broken = '{"schemaVersion":1,';
  await writeFile(path.join(store, 'releases.json'), broken);
  expect((await readRegistry(store)).activeReleaseId).toBeNull();
  const backup = (await readdir(store)).find(name => name.startsWith('releases.json.corrupt-'));
  expect(backup).toBeDefined();
  expect(await readFile(path.join(store, backup!), 'utf8')).toBe(broken);
  expect(await readFile(path.join(store, 'releases.json'), 'utf8').catch(() => null)).toBeNull();
  expect((await readUpdateState(store)).lastError).toMatchObject({ code: 'registry_corrupt' });
  // Once quarantined, a later read is a plain missing-file read and does not report again.
  expect((await readRegistry(store)).activeReleaseId).toBeNull();
});

it('lets a rebuilt image take release authority while a plain restart keeps the managed release', async () => {
  const store = await mkdtemp(path.join(tmpdir(), 'mk-image-'));
  const imageA = '0123456789abcdef0123456789abcdef01234567', imageB = '89abcdef0123456789abcdef0123456789abcdef';
  await writeRegistry(store, { ...emptyRegistry(), activeReleaseId: '1.0.0+0123456' });
  // First boot with image identity adopts it without touching the managed release.
  expect(await reconcileImageAuthority(store, await readRegistry(store), imageA)).toMatchObject({ activeReleaseId: '1.0.0+0123456', bootstrapCommitSha: imageA });
  // Same image (a container restart) keeps the managed release.
  expect(await reconcileImageAuthority(store, await readRegistry(store), imageA)).toMatchObject({ activeReleaseId: '1.0.0+0123456' });
  // A different image was rebuilt from source: the image wins and the managed registry is quarantined, not deleted.
  await writeFile(path.join(store, 'current'), 'bootstrap');
  expect((await reconcileImageAuthority(store, await readRegistry(store), imageB)).activeReleaseId).toBeNull();
  expect((await readdir(store)).find(name => name.startsWith('releases.json.image-rebuild-'))).toBeDefined();
  await expect(readFile(path.join(store, 'current'), 'utf8')).rejects.toThrow();
});

it('assets bridge unions both dists and fails closed on a same-path byte conflict', async () => {
  const store = await mkdtemp(path.join(tmpdir(), 'mk-bridge-'));
  const target = await distWith('index-2.js', 'new', { 'shared.js': 'same' });
  const active = await distWith('index-1.js', 'old', { 'shared.js': 'same' });
  const bridge = await buildAssetsBridge({ store, targetReleaseId: '0.12.0+584c0dc', targetDist: target, activeDist: active });
  expect(bridge).toMatchObject({ files: 3, retained: 1 });
  expect(await readFile(path.join(bridge.root, 'assets/index-1.js'), 'utf8')).toBe('old');
  await writeFile(path.join(active, 'assets/shared.js'), 'different');
  await expect(buildAssetsBridge({ store, targetReleaseId: '0.12.0+584c0dc', targetDist: target, activeDist: active })).rejects.toMatchObject({ code: 'assets_conflict' });
});

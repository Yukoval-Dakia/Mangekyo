import { expect, it, onTestFinished } from 'vitest';
import { mkdtemp, readdir, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LockBusy, acquireLock, readRegistry, readUpdateState } from './state.ts';

it('exclusive lock blocks a live holder, reclaims a dead one', async () => {
  const store = await mkdtemp(path.join(tmpdir(), 'mk-store-'));
  onTestFinished(() => rm(store, { recursive: true, force: true }));
  const release = await acquireLock(store);
  await expect(acquireLock(store)).rejects.toBeInstanceOf(LockBusy);
  await release();
  await writeFile(path.join(store, 'updater.lock'), '99999999');
  const reclaimed = await acquireLock(store);
  expect(await readFile(path.join(store, 'updater.lock'), 'utf8')).toBe(String(process.pid));
  await reclaimed();
});

it('quarantines a corrupt registry instead of silently treating it as empty', async () => {
  const store = await mkdtemp(path.join(tmpdir(), 'mk-corrupt-'));
  onTestFinished(() => rm(store, { recursive: true, force: true }));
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

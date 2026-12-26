import { expect, it } from 'vitest';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { releaseDirectory } from './fixtures/release.ts';
import path from 'node:path';
import { LockBusy, acquireLock, readRegistry, readUpdateState } from './state.ts';

it('exclusive lock blocks a live holder, reclaims a dead one', async () => {
  const store = await releaseDirectory();
  const release = await acquireLock(store);
  await expect(acquireLock(store)).rejects.toBeInstanceOf(LockBusy);
  await release();
  await writeFile(path.join(store, 'updater.lock'), '99999999');
  const reclaimed = await acquireLock(store);
  expect(await readFile(path.join(store, 'updater.lock'), 'utf8')).toBe(String(process.pid));
  await reclaimed();
});

it('quarantines a corrupt registry instead of silently treating it as empty', async () => {
  const store = await releaseDirectory();
  const broken = '{"schemaVersion":1,';
  await writeFile(path.join(store, 'releases.json'), broken);
  expect((await readRegistry(store)).activeReleaseId).toBeNull();
  const backups = async () => (await readdir(store)).filter(name => name.startsWith('releases.json.corrupt-'));
  const [backup] = await backups();
  expect(backup).toBeDefined();
  expect(await readFile(path.join(store, backup!), 'utf8')).toBe(broken);
  await expect(readFile(path.join(store, 'releases.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await readUpdateState(store)).lastError).toMatchObject({ code: 'registry_corrupt' });
  expect((await readRegistry(store)).activeReleaseId).toBeNull();
  expect(await backups()).toEqual([backup]);
});

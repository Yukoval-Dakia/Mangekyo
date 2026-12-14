import { expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveRegisteredTarget } from './daemon.ts';
import { fakeRelease, K1_SHA } from './fixtures/release.ts';
import { rollbackCompatibility } from './manifest.ts';
import { emptyRegistry } from './state.ts';

it('only stages registered releases with matching bytes', async ({ onTestFinished }) => {
  const release = await fakeRelease();
  const store = await mkdtemp(path.join(tmpdir(), 'mk-reg-'));
  onTestFinished(async () => {
    await rm(store, { recursive: true, force: true });
    await rm(release.dir, { recursive: true, force: true });
  });
  const { releaseId } = release.manifest;
  const entry = { ...release.manifest, manifestPath: 'x', managementMode: 'managed' as const };
  const registry = { ...emptyRegistry(), activeReleaseId: releaseId, releases: { [releaseId]: entry } };
  await mkdir(path.join(store, 'releases'));
  await symlink(release.dir, path.join(store, 'releases', K1_SHA), 'dir');
  const target = (id: string) => resolveRegisteredTarget(store, registry, id);
  expect(await target(releaseId)).toMatchObject({ releaseId, commitSha: K1_SHA });
  await expect(target('../' + releaseId)).rejects.toMatchObject({ code: 'invalid_request' });
  await expect(target('0.12.0+deadbee')).rejects.toMatchObject({ code: 'release_not_registered' });
  await writeFile(path.join(release.dist, 'index.html'), 'modified');
  await expect(target(releaseId)).rejects.toMatchObject({ code: 'release_unverified' });
});

it('only rolls back to a build known to support the database schema', () => {
  const target = { releaseId: '0.13.0+fa5687b', version: '0.13.0', maxSchemaVersion: 19 };
  expect(rollbackCompatibility(target, 19)).toEqual({ compatible: true });
  expect(rollbackCompatibility(target, 22)).toMatchObject({ compatible: false, code: 'rollback_schema_incompatible' });
  expect(rollbackCompatibility({ ...target, maxSchemaVersion: null }, 22)).toMatchObject({ code: 'rollback_schema_unknown' });
  expect(rollbackCompatibility(target, null)).toMatchObject({ code: 'schema_unknown' });
});

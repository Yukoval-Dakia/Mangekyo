import { expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveRegisteredTarget } from './daemon.ts';
import { fakeRelease, K1_SHA } from './fixtures/release.ts';
import { moduleRepoRoot, resolveTsxLoader, rollbackCompatibility } from './manifest.ts';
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

it('resolves tsx loader and Dockerfile.studio CMD without private .pnpm symlinks', async () => {
  const loader = resolveTsxLoader(moduleRepoRoot);
  expect(loader).not.toContain('/.pnpm/node_modules/');
  expect((await stat(loader)).isFile()).toBe(true);
  expect(resolveTsxLoader(tmpdir())).toBe(loader);

  const dockerfile = await readFile(path.join(moduleRepoRoot, 'deploy/Dockerfile.studio'), 'utf8');
  const cmdLine = dockerfile.split('\n').find(line => line.trim().startsWith('CMD '));
  expect(cmdLine).toBeDefined();
  const args = JSON.parse(cmdLine!.trim().slice(4)) as string[];
  const importIdx = args.indexOf('--import');
  expect(importIdx).toBeGreaterThan(-1);
  const cmdLoader = args[importIdx + 1] ?? '';
  expect(cmdLoader).not.toContain('.pnpm/node_modules/');
  expect(cmdLoader.startsWith('/app/')).toBe(true);
  const relLoader = cmdLoader.slice('/app/'.length);
  expect((await stat(path.join(moduleRepoRoot, relLoader))).isFile()).toBe(true);
  expect((await stat(path.join(moduleRepoRoot, args[args.length - 1] ?? ''))).isFile()).toBe(true);
});

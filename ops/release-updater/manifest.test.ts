import { expect, it } from 'vitest';
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assetsManifest, kernelSchemaVersion, parseReleaseMeta, resolveRunningRelease, rollbackCompatibility, sha256File, verifyRelease } from './manifest.ts';
import { fakeRelease, K1_SHA } from './fixtures/release.ts';
import { packRelease } from '../../scripts/release/pack-release.mjs';

it('verifies every byte of a release and rejects tampering or unsigned packages', async () => {
  const release = await fakeRelease();
  expect((await verifyRelease(release.dir)).ok).toBe(true);
  await writeFile(path.join(release.dist, 'index.html'), '<script src="/assets/index-2.js"></script>');
  expect(await verifyRelease(release.dir)).toMatchObject({ ok: false, reason: 'integrity_index_mismatch' });
  release.manifest.artifacts.indexHtmlSha256 = await sha256File(path.join(release.dist, 'index.html'));
  release.manifest.verification.status = 'unverified';
  await release.write();
  expect(await verifyRelease(release.dir)).toMatchObject({ ok: false, reason: 'release_unverified' });
  expect(await verifyRelease(release.dir + '-missing')).toMatchObject({ ok: false, reason: 'manifest_missing' });
  expect(() => parseReleaseMeta({ schemaVersion: 1, version: 'x', minSchemaVersion: 1 })).toThrow();
});

it('falls back to release-meta.json in readonly mode and never throws', async () => {
  const release = await fakeRelease();
  const managed = await resolveRunningRelease({ MANGEKYO_RELEASE_DIR: release.dir, MANGEKYO_BUILD_ID: 'dev-test' });
  expect(managed).toMatchObject({ releaseId: '0.12.0+584c0dc', managementMode: 'managed', source: 'manifest' });
  const readonly = await resolveRunningRelease({ MANGEKYO_RELEASE_DIR: path.dirname(release.dir), MANGEKYO_BUILD_ID: 'dev-865881d490a5c2a20368' });
  expect(readonly).toMatchObject({ version: 'dev', managementMode: 'readonly' });
  await expect(readFile(path.join(release.dir, 'assets/nope'), 'utf8')).rejects.toThrow();
});

it('records the kernel schema a build can start on and refuses to pack a release whose bound is unknown', async () => {
  const release = await fakeRelease();
  // no kernel in the fixture and nothing declared: the bound cannot be known, so packing fails closed instead of guessing
  await expect(packRelease({ releaseDir: release.dir, commitSha: K1_SHA, buildId: 'dev-test' })).rejects.toThrow(/maxSchemaVersion/);
  const declared = await fakeRelease({ maxSchemaVersion: 19 });
  const manifest = await packRelease({ releaseDir: declared.dir, commitSha: K1_SHA, buildId: 'dev-test', verification: { status: 'verified', verifiedAt: new Date().toISOString(), gates: {} } });
  expect(manifest.maxSchemaVersion).toBe(19);
  expect(await verifyRelease(declared.dir)).toMatchObject({ ok: true, maxSchemaVersion: 19 });
  // a manifest packed before the field existed stays verifiable; its bound is only what the release itself can prove
  const legacy = await fakeRelease();
  expect(await verifyRelease(legacy.dir)).toMatchObject({ ok: true, maxSchemaVersion: null });
  delete legacy.manifest.maxSchemaVersion;
  legacy.manifest.minSchemaVersion = 19;
  legacy.manifest.maxSchemaVersion = 18;
  await legacy.write();
  expect(await verifyRelease(legacy.dir)).toMatchObject({ ok: false, reason: 'manifest_invalid' });
  expect(() => parseReleaseMeta({ schemaVersion: 1, version: '0.14.1', minSchemaVersion: 19, maxSchemaVersion: 18 })).toThrow();
});

it('a rollback is refused before any slot starts when the database schema outruns the target build', () => {
  const target = { releaseId: '0.13.0+fa5687b', version: '0.13.0', maxSchemaVersion: 19 };
  expect(rollbackCompatibility(target, 19)).toEqual({ compatible: true });
  expect(rollbackCompatibility(target, 22)).toMatchObject({ compatible: false, code: 'rollback_schema_incompatible', message: expect.stringContaining('最高只支持 v19') });
  expect(rollbackCompatibility({ ...target, maxSchemaVersion: null }, 22)).toMatchObject({ compatible: false, code: 'rollback_schema_unknown' });
  expect(rollbackCompatibility(target, null)).toMatchObject({ compatible: false, code: 'schema_unknown' });
});

it('a legacy manifest without the bound derives it from the release own kernel through the public workerStorage check', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mk-kernel-'));
  await mkdir(path.join(dir, 'kernel/src'), { recursive: true }); await mkdir(path.join(dir, 'runtime/host'), { recursive: true });
  // the real check's shape: refuse any installed version below the build's own migration count
  await writeFile(path.join(dir, 'kernel/src/schema.ts'), `export async function workerStorage(db: { query(): Promise<{ rows: { version: number }[] }> }): Promise<string> {
  const { rows: [{ version, minimum_worker_schema: minimum }] } = await db.query() as { rows: { version: number; minimum_worker_schema: number }[] };
  if (version < 7 || minimum > 7) throw new Error('Worker is incompatible with the installed kernel schema');
  return 'probe';
}`);
  expect(await kernelSchemaVersion(dir)).toBe(7);
  expect(await kernelSchemaVersion(path.join(dir, 'missing'))).toBeNull();
});

it('propagates MANGEKYO_COMMIT_SHA and MANGEKYO_BUILT_AT in readonly release-meta fallback', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mk-readonly-meta-'));
  await writeFile(
    path.join(dir, 'release-meta.json'),
    JSON.stringify({
      schemaVersion: 1,
      version: '0.17.2',
      codename: 'Test',
      channel: 'stable',
      minSchemaVersion: 24,
      title: 'Readonly Build',
      highlights: [],
      fixes: [],
    }),
  );
  const builtAt = '2026-12-08T15:00:00Z';
  const resolved = await resolveRunningRelease({
    MANGEKYO_RELEASE_DIR: dir,
    MANGEKYO_COMMIT_SHA: K1_SHA,
    MANGEKYO_BUILT_AT: builtAt,
  });
  expect(resolved).toMatchObject({
    commitSha: K1_SHA,
    releaseId: `0.17.2+${K1_SHA.slice(0, 7)}`,
    builtAt,
    managementMode: 'readonly',
    source: 'meta',
  });
  const withoutBuiltAt = await resolveRunningRelease({
    MANGEKYO_RELEASE_DIR: dir,
    MANGEKYO_COMMIT_SHA: K1_SHA,
    MANGEKYO_BUILT_AT: '   ',
  });
  expect(withoutBuiltAt.builtAt).toBeNull();
});

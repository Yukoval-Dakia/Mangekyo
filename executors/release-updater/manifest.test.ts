import { expect, it } from 'vitest';
import { writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { assetsManifest, parseReleaseMeta, resolveRunningRelease, sha256File, verifyRelease } from './manifest.ts';
import { fakeRelease } from './fixtures/release.ts';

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

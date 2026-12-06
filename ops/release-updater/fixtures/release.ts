import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assetsManifest, sha256File } from '../manifest.ts';

export const K1_SHA = '584c0dc3c6b554e8d1888b7e2afbf88e2b8a3202';

/** A fully verified release directory: meta, manifest, index.html, offline-shell.js and one hashed asset. */
export async function fakeRelease(meta: Record<string, unknown> = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'mk-release-'));
  const dist = path.join(dir, 'surfaces/web/dist');
  await mkdir(path.join(dist, 'assets'), { recursive: true });
  await writeFile(path.join(dist, 'index.html'), '<script src="/assets/index-1.js"></script>');
  await writeFile(path.join(dist, 'offline-shell.js'), 'self.addEventListener("install", () => {});');
  await writeFile(path.join(dist, 'assets/index-1.js'), 'console.log(1)');
  const releaseMeta = { schemaVersion: 1, version: '0.12.0', codename: 'R1', channel: 'stable', minSchemaVersion: 14, title: 't', highlights: [], fixes: [], ...meta };
  await writeFile(path.join(dir, 'release-meta.json'), JSON.stringify(releaseMeta));
  const assets = await assetsManifest(dist);
  const manifest = {
    schemaVersion: 1, releaseId: `${releaseMeta.version}+584c0dc`, commitSha: K1_SHA, version: releaseMeta.version, channel: 'stable',
    codename: 'R1', temporalBuildId: 'dev-test', builtAt: new Date().toISOString(), minSchemaVersion: releaseMeta.minSchemaVersion, title: 't', highlights: [], fixes: [],
    ...(meta.maxSchemaVersion === undefined ? {} : { maxSchemaVersion: meta.maxSchemaVersion as number }),
    artifacts: { webDist: 'surfaces/web/dist', assetCount: assets.entries.length, indexHtmlSha256: await sha256File(path.join(dist, 'index.html')),
      offlineShellSha256: await sha256File(path.join(dist, 'offline-shell.js')), assetsManifestSha256: assets.digest },
    verification: { status: 'verified', verifiedAt: new Date().toISOString(), gates: { unit: 'pass' } },
  };
  const write = () => writeFile(path.join(dir, 'release-manifest.json'), JSON.stringify(manifest));
  await write();
  return { dir, dist, manifest, write };
}

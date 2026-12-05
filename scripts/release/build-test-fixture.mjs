#!/usr/bin/env node
// Test-only helper: copy a built release source, optionally patch version/meta/server behavior,
// build a signed bundle + feed with a scratch Ed25519 key, and print machine-readable paths.

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateReleaseKeyPair } from '../../executors/release-updater/bundle.ts';
import { buildBundle } from './build-bundle.mjs';

const args = process.argv.slice(2);
const flag = (name, fallback) => { const index = args.indexOf(name); return index < 0 ? fallback : args[index + 1]; };
const repo = fileURLToPath(new URL('../../', import.meta.url));
process.env.COPYFILE_DISABLE = '1';
const outRoot = path.resolve(flag('--out-root', await fs.mkdtemp(path.join(os.tmpdir(), 'mk-man39-release-'))));
const version = flag('--version', '0.14.3');
const mode = flag('--mode', 'good');
const commitSha = flag('--commit-sha', createHash('sha256').update(`${version}:${mode}:${Date.now()}`).digest('hex'));
const sourceCopy = path.join(outRoot, 'source');
await fs.mkdir(outRoot, { recursive: true });
const include = [
  'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'release-meta.json',
  'kernel', 'modules', 'executors', 'runtime', 'surfaces/shared', 'surfaces/web/dist', 'surfaces/web/package.json',
];
await fs.mkdir(sourceCopy, { recursive: true });
for (const item of include) {
  await fs.cp(path.join(repo, item), path.join(sourceCopy, item), {
    recursive: true,
    filter: src => {
      const rel = path.relative(repo, src).split(path.sep).join('/');
      return !rel.includes('node_modules') && !path.basename(rel).startsWith('.') && !path.basename(src).startsWith('.') && !rel.endsWith('.test.ts') && !rel.includes('/test/') && !rel.includes('/tests/') && !rel.includes('/fixtures/');
    },
  }).catch(error => { if (error?.code !== 'ENOENT') throw error; });
}
// macOS can materialize AppleDouble sidecars while copying onto a different filesystem; remove them deterministically.
async function removeAppleDouble(dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.name.startsWith('._')) { await fs.rm(full, { recursive: true, force: true }); continue; }
    if (entry.isDirectory()) await removeAppleDouble(full);
  }
}
await removeAppleDouble(sourceCopy);
// Test bundles share the image-provided /app/node_modules; kernelSchemaVersion's subprocess probe
// cannot resolve workspace deps from this dependency-free copy, so pin the current schema bound explicitly.
// The source of truth is the migration array: count inline async migrations plus one-line migrate* entries.
const schemaSource = await fs.readFile(path.join(sourceCopy, 'kernel/src/schema.ts'), 'utf8');
const arrayStart = schemaSource.indexOf('const migrations = [');
const arrayEnd = schemaSource.indexOf('\n] as const;', arrayStart);
if (arrayStart < 0 || arrayEnd < 0) throw new Error('cannot locate kernel migration array');
const migrationBody = schemaSource.slice(arrayStart, arrayEnd);
const migrationCount = migrationBody.split('\n').reduce((count, line) => {
  const trimmed = line.trim();
  if (trimmed.startsWith('async (')) return count + 1;
  if (/^migrate[A-Za-z0-9_]+,?$/.test(trimmed)) return count + 1;
  return count;
}, 0);
const metaFile = path.join(sourceCopy, 'release-meta.json');
const meta = JSON.parse(await fs.readFile(metaFile, 'utf8'));
if (!migrationCount) throw new Error('cannot infer migration count from kernel/src/schema.ts');
meta.maxSchemaVersion = migrationCount;
meta.version = version;
meta.title = mode === 'crash' ? 'MAN-39 故意崩溃回滚演练' : mode === 'abi' ? 'MAN-39 Node ABI 守卫演练' : `MAN-39 容器内签名自升级演练 ${version}`;
meta.highlights = ['MAN-39 Docker 端到端验证发行包。'];
await fs.writeFile(metaFile, JSON.stringify(meta, null, 2));
if (mode === 'crash') {
  const server = path.join(sourceCopy, 'runtime/companion/server.ts');
  await fs.writeFile(server, 'console.error("intentional MAN-39 crash fixture"); process.exit(1);\n');
}
let keys = generateReleaseKeyPair();
if (process.env.MAN39_TEST_PRIVATE_KEY && process.env.MAN39_TEST_PUBLIC_KEY) {
  keys = { privateKey: process.env.MAN39_TEST_PRIVATE_KEY, publicKey: process.env.MAN39_TEST_PUBLIC_KEY };
}
await fs.writeFile(path.join(outRoot, 'private.pem'), keys.privateKey, { mode: 0o600 });
await fs.writeFile(path.join(outRoot, 'public.pem'), keys.publicKey);
const built = await buildBundle({
  source: sourceCopy,
  out: path.join(outRoot, 'bundle.tar.gz'),
  feedOut: path.join(outRoot, 'feed.json'),
  privateKey: keys.privateKey,
  publicKey: keys.publicKey,
  commitSha,
  buildId: `man39-${mode}-${version}`,
  minNodeMajor: mode === 'abi' ? 99 : 22,
  skipBuild: true,
});
// Point bundleUrl at the test HTTP feed server's canonical path.
const feed = JSON.parse(await fs.readFile(path.join(outRoot, 'feed.json'), 'utf8'));
feed.releases[0].bundleUrl = '/bundle.tar.gz';
const { canonicalManifestPayload, signManifestPayload } = await import('../../executors/release-updater/bundle.ts');
feed.releases[0].signature = signManifestPayload(canonicalManifestPayload(feed.releases[0]), keys.privateKey);
await fs.writeFile(path.join(outRoot, 'feed.json'), JSON.stringify(feed, null, 2));
console.log(JSON.stringify({
  outRoot, feedFile: path.join(outRoot, 'feed.json'), bundleFile: built.bundleFile,
  publicKey: keys.publicKey, privateKeyFile: path.join(outRoot, 'private.pem'),
  releaseId: built.manifest.releaseId, version, commitSha, mode,
  bundleSha256: built.manifest.bundleSha256, bundleSizeBytes: built.manifest.bundleSizeBytes,
}));

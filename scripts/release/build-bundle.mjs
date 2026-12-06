#!/usr/bin/env node
// Build a signed immutable .tar.gz release bundle and (optionally) a release feed JSON.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packRelease } from './pack-release.mjs';
import { canonicalManifestPayload, generateReleaseKeyPair, keyIdFor, signManifestPayload } from '../../ops/release-updater/bundle.ts';

const args = process.argv.slice(2);
const flag = (name, fallback) => { const index = args.indexOf(name); return index < 0 ? fallback : args[index + 1]; };
const has = name => args.includes(name);
const repo = fileURLToPath(new URL('../../', import.meta.url));
process.env.COPYFILE_DISABLE = '1';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const run = (command, argv, cwd, input) => {
  const result = spawnSync(command, argv, { cwd, input, encoding: input ? 'buffer' : 'utf8', maxBuffer: 1 << 26 });
  if (result.status !== 0) throw new Error(`${command} ${argv.join(' ')} 失败：${String(result.stderr || result.stdout).slice(-800)}`);
  return result.stdout;
};

function usage() {
  throw new Error('用法：node scripts/release/build-bundle.mjs --source <发布目录> [--out bundle.tar.gz] [--feed-out feed.json] [--key-file ed25519.pem] [--bundle-url URL] [--commit-sha sha] [--build-id id] [--skip-build]');
}

function normalizePrivateKey(text) {
  return text.trim().replace(/\\n/g, '\n') + '\n';
}

async function copyReleaseSource(source, staging) {
  const include = [
    'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'release-meta.json',
    'kernel', 'packages', 'modules', 'executors', 'ops', 'runtime', 'surfaces/shared', 'surfaces/web/dist', 'surfaces/web/package.json',
  ];
  for (const item of include) {
    const from = path.join(source, item);
    const to = path.join(staging, item);
    try {
      await fs.cp(from, to, {
        recursive: true,
        filter: src => {
          const rel = path.relative(source, src).split(path.sep).join('/');
          return !rel.includes('node_modules') && !path.basename(rel).startsWith('.') && !path.basename(src).startsWith('.') && !rel.endsWith('.test.ts') && !rel.includes('/test/') && !rel.includes('/tests/') && !rel.includes('/fixtures/');
        },
      });
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
}

async function createTarGz(staging, outFile) {
  const entries = (await fs.readdir(staging)).sort();
  await fs.mkdir(path.dirname(outFile), { recursive: true });
  run('tar', ['-czf', outFile, '-C', staging, ...entries], repo);
}

async function removeAppleDouble(dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.name.startsWith('._')) { await fs.rm(full, { recursive: true, force: true }); continue; }
    if (entry.isDirectory()) await removeAppleDouble(full);
  }
}

export async function buildBundle(options) {
  const source = path.resolve(options.source || '');
  if (!source) usage();
  const commitSha = options.commitSha ?? process.env.MANGEKYO_COMMIT_SHA
    ?? String(run('git', ['rev-parse', 'HEAD'], source)).trim();
  if (!/^[0-9a-f]{40}$/.test(commitSha)) throw new Error(`commitSha 无效：${commitSha}`);
  if (!options.skipBuild) {
    run('pnpm', ['build:kernel'], source);
    run('pnpm', ['--filter', '@mangekyo/web', 'build'], source);
  }
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'mk-bundle-'));
  try {
    const staging = path.join(work, 'bundle');
    await fs.mkdir(staging, { recursive: true });
    await copyReleaseSource(source, staging);
    await removeAppleDouble(staging);
    const base = await packRelease({
      releaseDir: staging,
      commitSha,
      buildId: options.buildId,
      verification: { status: 'verified', verifiedAt: new Date().toISOString(), gates: { signedBundle: true } },
    });
    const outFile = path.resolve(options.out || path.join(work, `${base.releaseId}.tar.gz`));
    const privateKey = normalizePrivateKey(options.privateKey ?? await fs.readFile(path.resolve(options.keyFile || ''), 'utf8').catch(() => ''));
    if (!privateKey) {
      const generated = generateReleaseKeyPair();
      await fs.writeFile(path.join(work, 'generated-release-key.pem'), generated.privateKey, { mode: 0o600 });
      throw new Error(`缺少 Ed25519 私钥；请传 --key-file。已在 ${path.join(work, 'generated-release-key.pem')} 生成测试密钥对。`);
    }
    const publicKey = normalizePrivateKey(options.publicKey ?? process.env.MANGEKYO_RELEASE_PUBLIC_KEY ?? '');
    const manifest = {
      ...base,
      minNodeMajor: Number(options.minNodeMajor ?? process.env.MANGEKYO_RELEASE_MIN_NODE_MAJOR ?? 22),
      bundleSha256: '0'.repeat(64),
      bundleSizeBytes: 1,
      ...(options.bundleUrl ? { bundleUrl: options.bundleUrl } : {}),
      keyId: keyIdFor(publicKey || ''),
    };
    if (!publicKey) {
      // Deriving the public half keeps accidental key-file-only invocations consistent.
      const { createPrivateKey, createPublicKey } = await import('node:crypto');
      manifest.keyId = keyIdFor(createPublicKey(createPrivateKey(privateKey)).export({ type: 'spki', format: 'pem' }).toString());
    }
    // Detached signing: the archive contains an identity manifest with placeholder digest fields;
    // the feed's detached Ed25519 signature covers the real archive SHA-256 and byte size.
    // The supervisor verifies those exact archive bytes before extraction, then cross-checks identity.
    manifest.signature = signManifestPayload(canonicalManifestPayload(manifest), privateKey);
    await fs.writeFile(path.join(staging, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    await createTarGz(staging, outFile);
    const sealedBytes = await fs.readFile(outFile);
    manifest.bundleSha256 = sha256(sealedBytes);
    manifest.bundleSizeBytes = sealedBytes.length;
    manifest.signature = signManifestPayload(canonicalManifestPayload(manifest), privateKey);
    const feed = { schemaVersion: 1, channel: manifest.channel, releases: [manifest] };
    if (options.feedOut) await fs.writeFile(path.resolve(options.feedOut), JSON.stringify(feed, null, 2) + '\n');
    return { manifest, feed, bundleFile: outFile, bundleSha256: manifest.bundleSha256, bundleSizeBytes: manifest.bundleSizeBytes };
  } finally {
    if (!options.keepWork) await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const source = flag('--source', '');
  if (!source) usage();
  const result = await buildBundle({
    source,
    out: flag('--out'),
    feedOut: flag('--feed-out'),
    keyFile: flag('--key-file'),
    privateKey: process.env.MANGEKYO_RELEASE_PRIVATE_KEY,
    publicKey: process.env.MANGEKYO_RELEASE_PUBLIC_KEY,
    bundleUrl: flag('--bundle-url'),
    commitSha: flag('--commit-sha'),
    buildId: flag('--build-id'),
    minNodeMajor: flag('--min-node-major'),
    skipBuild: has('--skip-build'),
    keepWork: has('--keep-work'),
  });
  console.log(JSON.stringify({
    releaseId: result.manifest.releaseId,
    commitSha: result.manifest.commitSha,
    version: result.manifest.version,
    bundleFile: result.bundleFile,
    bundleSha256: result.bundleSha256,
    bundleSizeBytes: result.bundleSizeBytes,
    keyId: result.manifest.keyId,
  }));
}

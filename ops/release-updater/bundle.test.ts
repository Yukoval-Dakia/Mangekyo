import { expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  assertFeedUrl, canonicalManifestPayload, chooseFeedCandidate, extractVerifiedBundle, generateReleaseKeyPair,
  keyIdFor, signManifestPayload, verifySignedManifest, type SignedReleaseManifest,
} from './bundle.ts';
import { fakeRelease, K1_SHA } from './fixtures/release.ts';
import { sha256 } from './manifest.ts';

const run = promisify(execFile);

async function signedFixture(options: { minNodeMajor?: number; mutate?: (manifest: SignedReleaseManifest) => void } = {}) {
  const release = await fakeRelease({ maxSchemaVersion: 19 });
  const keys = generateReleaseKeyPair();
  const manifest = {
    ...release.manifest,
    maxSchemaVersion: 19,
    minNodeMajor: options.minNodeMajor ?? 1,
    bundleSha256: '0'.repeat(64),
    bundleSizeBytes: 1,
    keyId: keyIdFor(keys.publicKey),
    signature: '',
  };
  manifest.signature = signManifestPayload(canonicalManifestPayload(manifest as unknown as Record<string, unknown>), keys.privateKey);
  options.mutate?.(manifest as SignedReleaseManifest);
  return { release, keys, manifest: manifest as SignedReleaseManifest };
}

async function tarGzip(dir: string, archive: string) {
  await run('tar', ['-czf', archive, '-C', dir, ...await readdir(dir)]);
}

it('verifies Ed25519 signed manifests and rejects tampering or incompatible Node ABI', async () => {
  const { keys, manifest } = await signedFixture();
  const env = { ...process.env, MANGEKYO_RELEASE_PUBLIC_KEY: keys.publicKey };
  expect(verifySignedManifest(manifest, env)).toMatchObject({ ok: true, manifest: { releaseId: manifest.releaseId } });
  const tampered = { ...manifest, title: 'tampered' };
  expect(verifySignedManifest(tampered, env)).toMatchObject({ ok: false, reason: 'release_unverified' });
  expect(verifySignedManifest(manifest, { ...process.env, MANGEKYO_RELEASE_PUBLIC_KEY: generateReleaseKeyPair().publicKey }))
    .toMatchObject({ ok: false, reason: 'release_unverified' });
  const abi = { ...manifest, minNodeMajor: 99 };
  abi.signature = signManifestPayload(canonicalManifestPayload(abi as unknown as Record<string, unknown>), keys.privateKey);
  expect(verifySignedManifest(abi, env)).toMatchObject({ ok: false, reason: 'base_image_upgrade_required' });
  expect(chooseFeedCandidate([abi], '0.11.0', env).rejection).toMatchObject({ reason: 'base_image_upgrade_required' });
});

it('feed URLs require HTTPS except explicit loopback test feeds', () => {
  expect(() => assertFeedUrl('https://updates.example.com/feed.json')).not.toThrow();
  expect(() => assertFeedUrl('http://updates.example.com/feed.json')).toThrow(/HTTPS/);
  expect(assertFeedUrl('http://127.0.0.1:9999/feed.json', { ...process.env, MANGEKYO_ALLOW_LOCAL_FEED: '1' }).hostname).toBe('127.0.0.1');
  expect(assertFeedUrl('http://host.docker.internal:9999/feed.json', { ...process.env, MANGEKYO_ALLOW_LOCAL_FEED: '1' }).hostname).toBe('host.docker.internal');
  expect(() => assertFeedUrl('http://127.0.0.1:9999/feed.json', { ...process.env, MANGEKYO_ALLOW_LOCAL_FEED: '0' })).toThrow(/HTTPS/);
});

it('extracts a byte-verified bundle, links shared node_modules, and rejects traversal symlinks', async () => {
  const { release, manifest } = await signedFixture();
  const work = await mkdtemp(path.join(tmpdir(), 'mk-bundle-test-'));
  const archive = path.join(work, 'release.tar.gz');
  await tarGzip(release.dir, archive);
  const preliminary = Buffer.from(await readFile(archive));
  const preliminarySigned = { ...manifest, bundleSha256: sha256(preliminary), bundleSizeBytes: preliminary.length };
  await writeFile(path.join(release.dir, 'release-manifest.json'), JSON.stringify(preliminarySigned));
  await tarGzip(release.dir, archive);
  const bytes = Buffer.from(await readFile(archive));
  const signed = { ...manifest, bundleSha256: sha256(bytes), bundleSizeBytes: bytes.length };
  const target = path.join(work, 'target');
  const extracted = await extractVerifiedBundle({ bytes, manifest: signed, targetDir: target });
  expect(extracted.manifest.releaseId).toBe(signed.releaseId);
  expect((await import('node:fs/promises').then(fs => fs.lstat(path.join(target, 'node_modules')))).isSymbolicLink()).toBe(true);
  const bad = Buffer.from(bytes);
  bad[bad.length - 20] = (bad[bad.length - 20] ?? 0) ^ 1;
  await expect(extractVerifiedBundle({ bytes: bad, manifest: signed, targetDir: path.join(work, 'bad') })).rejects.toMatchObject({ code: 'release_unverified' });

  const evil = await mkdtemp(path.join(tmpdir(), 'mk-evil-release-'));
  await mkdir(path.join(evil, 'surfaces/web/dist'), { recursive: true });
  await writeFile(path.join(evil, 'release-meta.json'), await readFile(path.join(release.dir, 'release-meta.json'), 'utf8'));
  await writeFile(path.join(evil, 'release-manifest.json'), JSON.stringify(signed));
  await writeFile(path.join(evil, 'surfaces/web/dist/index.html'), await readFile(path.join(release.dist, 'index.html')));
  await symlink('/etc/passwd', path.join(evil, 'escape'));
  const evilArchive = path.join(work, 'evil.tar.gz');
  await tarGzip(evil, evilArchive);
  let evilBytes = Buffer.from(await readFile(evilArchive));
  const evilSigned = { ...signed, bundleSha256: sha256(evilBytes), bundleSizeBytes: evilBytes.length };
  await writeFile(path.join(evil, 'release-manifest.json'), JSON.stringify(evilSigned));
  await tarGzip(evil, evilArchive);
  evilBytes = Buffer.from(await readFile(evilArchive));
  evilSigned.bundleSha256 = sha256(evilBytes);
  evilSigned.bundleSizeBytes = evilBytes.length;
  await expect(extractVerifiedBundle({ bytes: evilBytes, manifest: evilSigned, targetDir: path.join(work, 'evil-target') }))
    .rejects.toMatchObject({ code: 'release_unverified', message: expect.stringContaining('符号链接越界') });
  await rm(work, { recursive: true, force: true });
});

it('fixture shape stays signed-manifest compatible', async () => {
  const { manifest } = await signedFixture({ mutate: m => { m.commitSha = K1_SHA; } });
  expect(manifest.commitSha).toBe(K1_SHA);
});

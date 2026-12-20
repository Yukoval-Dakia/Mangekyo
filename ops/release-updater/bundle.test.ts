import { expect, it, onTestFinished } from 'vitest';
import { lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  assertFeedUrl, canonicalManifestPayload, chooseFeedCandidate, extractVerifiedBundle, generateReleaseKeyPair,
  keyIdFor, signManifestPayload, verifySignedManifest, type SignedReleaseManifest,
} from './bundle.ts';
import { fakeRelease } from './fixtures/release.ts';
import { sha256 } from './manifest.ts';

const run = promisify(execFile);

const sign = (manifest: Record<string, unknown>, privateKey: string) =>
  signManifestPayload(canonicalManifestPayload(manifest), privateKey);

async function signedFixture() {
  const release = await fakeRelease({ maxSchemaVersion: 19 });
  onTestFinished(() => rm(release.dir, { recursive: true, force: true }));
  const keys = generateReleaseKeyPair();
  const manifest = {
    ...release.manifest, maxSchemaVersion: 19, minNodeMajor: 1, bundleSha256: '0'.repeat(64),
    bundleSizeBytes: 1, keyId: keyIdFor(keys.publicKey), signature: '',
  };
  manifest.signature = sign(manifest as unknown as Record<string, unknown>, keys.privateKey);
  return { release, keys, manifest: manifest as SignedReleaseManifest };
}

async function packSigned(dir: string, archive: string, manifest: SignedReleaseManifest) {
  await run('tar', ['-czf', archive, '-C', dir, ...await readdir(dir)]);
  const bytes = Buffer.from(await readFile(archive));
  return { bytes, signed: { ...manifest, bundleSha256: sha256(bytes), bundleSizeBytes: bytes.length } };
}

it('verifies Ed25519 signed manifests and rejects tampering or incompatible Node ABI', async () => {
  const { keys, manifest } = await signedFixture();
  const env = (key = keys.publicKey) => ({ ...process.env, MANGEKYO_RELEASE_PUBLIC_KEY: key });
  const abi = { ...manifest, minNodeMajor: 99 };
  abi.signature = sign(abi as unknown as Record<string, unknown>, keys.privateKey);
  expect([
    verifySignedManifest(manifest, env()), verifySignedManifest({ ...manifest, title: 'tampered' }, env()),
    verifySignedManifest(manifest, env(generateReleaseKeyPair().publicKey)),
    verifySignedManifest(abi, env()), chooseFeedCandidate([abi], '0.11.0', env()).rejection,
  ]).toMatchObject([
    { ok: true, manifest: { releaseId: manifest.releaseId } }, { ok: false, reason: 'release_unverified' },
    { ok: false, reason: 'release_unverified' }, { ok: false, reason: 'base_image_upgrade_required' },
    { reason: 'base_image_upgrade_required' },
  ]);
});

it('feed URLs require HTTPS except explicit loopback test feeds', () => {
  expect(() => assertFeedUrl('https://updates.example.com/feed.json')).not.toThrow();
  expect(() => assertFeedUrl('http://updates.example.com/feed.json')).toThrow(/HTTPS/);
  const allow = { ...process.env, MANGEKYO_ALLOW_LOCAL_FEED: '1' };
  for (const host of ['127.0.0.1', 'host.docker.internal'])
    expect(assertFeedUrl('http://' + host + ':9999/feed.json', allow).hostname).toBe(host);
  expect(() => assertFeedUrl('http://127.0.0.1:9999/feed.json', { ...process.env, MANGEKYO_ALLOW_LOCAL_FEED: '0' }))
    .toThrow(/HTTPS/);
});

it('extracts a byte-verified bundle, links shared node_modules, and rejects traversal symlinks', async () => {
  const { release, manifest } = await signedFixture();
  const work = await mkdtemp(path.join(tmpdir(), 'mk-bundle-test-'));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const archive = path.join(work, 'release.tar.gz'), target = path.join(work, 'target');
  await writeFile(path.join(release.dir, 'release-manifest.json'), JSON.stringify(manifest));
  const { bytes, signed } = await packSigned(release.dir, archive, manifest);
  const extracted = await extractVerifiedBundle({ bytes, manifest: signed, targetDir: target });
  expect([extracted.manifest.releaseId, (await lstat(path.join(target, 'node_modules'))).isSymbolicLink()])
    .toEqual([signed.releaseId, true]);
  const bad = Buffer.from(bytes);
  bad[bad.length - 20] = (bad[bad.length - 20] ?? 0) ^ 1;
  await expect(extractVerifiedBundle({ bytes: bad, manifest: signed, targetDir: path.join(work, 'bad') }))
    .rejects.toMatchObject({ code: 'release_unverified' });
  await symlink('/etc/passwd', path.join(release.dir, 'escape'));
  const evil = await packSigned(release.dir, archive, manifest);
  await expect(extractVerifiedBundle({ bytes: evil.bytes, manifest: evil.signed, targetDir: path.join(work, 'evil-target') }))
    .rejects.toMatchObject({ code: 'release_unverified', message: expect.stringContaining('符号链接越界') });
});

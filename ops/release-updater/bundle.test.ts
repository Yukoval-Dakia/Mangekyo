import { expect, it, onTestFinished } from 'vitest';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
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

async function signedFixture() {
  const release = await fakeRelease({ maxSchemaVersion: 19 });
  onTestFinished(() => rm(release.dir, { recursive: true, force: true }));
  const keys = generateReleaseKeyPair();
  const manifest = {
    ...release.manifest,
    maxSchemaVersion: 19,
    minNodeMajor: 1,
    bundleSha256: '0'.repeat(64),
    bundleSizeBytes: 1,
    keyId: keyIdFor(keys.publicKey),
    signature: '',
  };
  manifest.signature = signManifestPayload(canonicalManifestPayload(manifest as unknown as Record<string, unknown>), keys.privateKey);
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
  const allow = { ...process.env, MANGEKYO_ALLOW_LOCAL_FEED: '1' };
  for (const host of ['127.0.0.1', 'host.docker.internal']) {
    expect(assertFeedUrl('http://' + host + ':9999/feed.json', allow).hostname).toBe(host);
  }
  expect(() => assertFeedUrl('http://127.0.0.1:9999/feed.json', { ...process.env, MANGEKYO_ALLOW_LOCAL_FEED: '0' })).toThrow(/HTTPS/);
});

it('extracts a byte-verified bundle, links shared node_modules, and rejects traversal symlinks', async () => {
  const { release, manifest } = await signedFixture();
  const work = await mkdtemp(path.join(tmpdir(), 'mk-bundle-test-'));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const archive = path.join(work, 'release.tar.gz');
  await writeFile(path.join(release.dir, 'release-manifest.json'), JSON.stringify(manifest));
  await tarGzip(release.dir, archive);
  const bytes = Buffer.from(await readFile(archive));
  const signed = { ...manifest, bundleSha256: sha256(bytes), bundleSizeBytes: bytes.length };
  const target = path.join(work, 'target');
  const extracted = await extractVerifiedBundle({ bytes, manifest: signed, targetDir: target });
  expect(extracted.manifest.releaseId).toBe(signed.releaseId);
  expect((await import('node:fs/promises').then(fs => fs.lstat(path.join(target, 'node_modules')))).isSymbolicLink()).toBe(true);
  const bad = Buffer.from(bytes);
  bad[bad.length - 20] = (bad[bad.length - 20] ?? 0) ^ 1;
  await expect(extractVerifiedBundle({ bytes: bad, manifest: signed, targetDir: path.join(work, 'bad') }))
    .rejects.toMatchObject({ code: 'release_unverified' });

  await symlink('/etc/passwd', path.join(release.dir, 'escape'));
  await tarGzip(release.dir, archive);
  const evilBytes = await readFile(archive);
  const evilSigned = { ...manifest, bundleSha256: sha256(evilBytes), bundleSizeBytes: evilBytes.length };
  await expect(extractVerifiedBundle({ bytes: evilBytes, manifest: evilSigned, targetDir: path.join(work, 'evil-target') }))
    .rejects.toMatchObject({ code: 'release_unverified', message: expect.stringContaining('符号链接越界') });
});

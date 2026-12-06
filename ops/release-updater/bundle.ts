import { generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { compareVersions, isCommitSha, isReleaseId, parseReleaseMeta, readJson, sha256, sha256File, shortSha, ReleaseError, type ReleaseManifest } from './manifest.ts';

export type BundleArtifact = {
  bundleSha256: string; bundleSizeBytes: number; bundleUrl?: string | undefined;
  signature: string; keyId: string;
};
export type SignedReleaseManifest = ReleaseManifest & {
  minNodeMajor: number; bundleSha256: string; bundleSizeBytes: number; bundleUrl?: string | undefined;
  signature: string; keyId: string;
};
export type ReleaseFeed = { schemaVersion: 1; channel: string; releases: SignedReleaseManifest[] };
export type VerifyFeedResult =
  | { ok: true; manifest: SignedReleaseManifest; payload: string }
  | { ok: false; reason: string; detail: string };

const run = promisify(execFile);
export const DEV_RELEASE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAtz+/2RuSUh8faiyBzpgEJpZtmq/fT1Bohvflcqyaw9g=\n-----END PUBLIC KEY-----\n`;

/** Canonical bytes covered by the detached Ed25519 signature: everything except the signature itself. */
export function canonicalManifestPayload(manifest: Record<string, unknown>): string {
  const entries = Object.entries(manifest)
    .filter(([key, value]) => key !== 'signature' && value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(Object.fromEntries(entries));
}

export function generateReleaseKeyPair() {
  const pair = generateKeyPairSync('ed25519');
  return {
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

export function keyIdFor(publicKey: string): string {
  return sha256(publicKey.replace(/\s+/g, '')).slice(0, 16);
}

export function signManifestPayload(payload: string, privateKey: string): string {
  return cryptoSign(null, Buffer.from(payload), privateKey).toString('base64');
}

export function verifyManifestSignature(payload: string, signature: string, publicKey: string): boolean {
  try {
    return cryptoVerify(null, Buffer.from(payload), publicKey, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

export function configuredPublicKeys(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const keys: Record<string, string> = { [keyIdFor(DEV_RELEASE_PUBLIC_KEY)]: DEV_RELEASE_PUBLIC_KEY };
  const rawPinned = env.MANGEKYO_RELEASE_PUBLIC_KEY?.trim();
  const pinned = rawPinned
    ? (env.MANGEKYO_RELEASE_PUBLIC_KEY_BASE64 === '1' ? Buffer.from(rawPinned, 'base64').toString('utf8') : rawPinned.replace(/\\n/g, '\n'))
    : '';
  if (pinned) keys[keyIdFor(pinned)] = pinned;
  return keys;
}

function validHex64(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function signedManifestProblem(value: unknown): string | null {
  const m = value as Partial<SignedReleaseManifest> | null;
  if (!m || m.schemaVersion !== 1 || !isCommitSha(m.commitSha) || !isReleaseId(m.releaseId)) return 'manifest_invalid';
  if (m.releaseId !== `${m.version}+${shortSha(m.commitSha)}`) return 'manifest_invalid';
  if (!Number.isInteger(m.minSchemaVersion) || (m.minSchemaVersion ?? 0) < 1) return 'manifest_invalid';
  if (!Number.isInteger(m.minNodeMajor) || (m.minNodeMajor ?? 0) < 1) return 'manifest_invalid';
  if (!validHex64(m.bundleSha256) || !Number.isInteger(m.bundleSizeBytes) || (m.bundleSizeBytes ?? 0) < 1) return 'manifest_invalid';
  if (typeof m.signature !== 'string' || typeof m.keyId !== 'string' || !m.artifacts || !validHex64(m.artifacts.indexHtmlSha256)) return 'manifest_invalid';
  return null;
}

/** Verifies the detached signature and runtime ABI of one feed manifest. Never accepts unsigned or incompatible releases. */
export function verifySignedManifest(value: unknown, env: NodeJS.ProcessEnv = process.env): VerifyFeedResult {
  const problem = signedManifestProblem(value);
  if (problem) return { ok: false, reason: 'release_unverified', detail: problem };
  const manifest = value as SignedReleaseManifest;
  const payload = canonicalManifestPayload(manifest as unknown as Record<string, unknown>);
  const keys = configuredPublicKeys(env);
  const key = keys[manifest.keyId];
  const signatureOk = key
    ? verifyManifestSignature(payload, manifest.signature, key)
    : Object.entries(keys)
      .filter(([id]) => id !== keyIdFor(DEV_RELEASE_PUBLIC_KEY) || !manifest.keyId)
      .some(([, candidate]) => verifyManifestSignature(payload, manifest.signature, candidate));
  if (!signatureOk) return { ok: false, reason: 'release_unverified', detail: `签名校验失败：${manifest.releaseId}` };
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (nodeMajor < manifest.minNodeMajor) {
    return { ok: false, reason: 'base_image_upgrade_required', detail: `此发行包要求 Node ${manifest.minNodeMajor}+，当前基础镜像为 Node ${nodeMajor}。` };
  }
  return { ok: true, manifest, payload };
}

export function parseReleaseFeed(value: unknown): SignedReleaseManifest[] {
  const feed = value as Partial<ReleaseFeed> | null;
  if (!feed || feed.schemaVersion !== 1 || !Array.isArray(feed.releases)) throw new ReleaseError('release_feed_invalid', '更新源返回了无法识别的版本清单。');
  return feed.releases;
}

function isLoopbackFeed(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]' || host === 'host.docker.internal';
}

export function assertFeedUrl(raw: string, env: NodeJS.ProcessEnv = process.env): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new ReleaseError('invalid_request', '更新源地址无效。'); }
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && env.MANGEKYO_ALLOW_LOCAL_FEED === '1' && isLoopbackFeed(url)) return url;
  throw new ReleaseError('invalid_request', '更新源必须使用 HTTPS；本机测试源仅在 MANGEKYO_ALLOW_LOCAL_FEED=1 时允许。');
}

export async function fetchBytesBounded(url: URL, maxBytes: number, timeoutMs: number): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new ReleaseError('release_download_failed', `下载失败（HTTP ${response.status}）。`);
  const length = Number(response.headers.get('content-length') ?? 0);
  if (length > maxBytes) throw new ReleaseError('release_download_failed', `发行包超过大小上限 ${maxBytes} 字节。`);
  if (!response.body) throw new ReleaseError('release_download_failed', '下载响应为空。');
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value);
    total += chunk.length;
    if (total > maxBytes) throw new ReleaseError('release_download_failed', `发行包超过大小上限 ${maxBytes} 字节。`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function fetchReleaseFeed(rawUrl: string, env: NodeJS.ProcessEnv = process.env, timeoutMs = 20_000): Promise<SignedReleaseManifest[]> {
  const url = assertFeedUrl(rawUrl, env);
  const body = await fetchBytesBounded(url, 2 * 1024 * 1024, timeoutMs);
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString('utf8')) as unknown; } catch { throw new ReleaseError('release_feed_invalid', '更新源不是有效 JSON。'); }
  return parseReleaseFeed(parsed);
}

/** Newest release strictly newer than current that passes signature and ABI checks; incompatible candidates surface as rejections. */
export function chooseFeedCandidate(feed: SignedReleaseManifest[], currentVersion: string, env: NodeJS.ProcessEnv = process.env) {
  const candidates = feed
    .filter(item => compareVersions(item.version, currentVersion) > 0)
    .sort((a, b) => compareVersions(b.version, a.version) || String(b.builtAt ?? '').localeCompare(String(a.builtAt ?? '')));
  let rejection: { releaseId: string; reason: string; detail: string } | null = null;
  for (const candidate of candidates) {
    const verified = verifySignedManifest(candidate, env);
    if (verified.ok) return { candidate: verified.manifest, rejection };
    rejection ??= { releaseId: candidate.releaseId ?? 'unknown', reason: verified.reason, detail: verified.detail };
  }
  return { candidate: null, rejection };
}

async function extractTar(archive: string, target: string): Promise<void> {
  await fs.mkdir(target, { recursive: true });
  await run('tar', ['-xzf', archive, '-C', target, '--no-same-owner', '--no-same-permissions'], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
}

export async function assertSafeExtractionTree(root: string): Promise<void> {
  async function walk(dir: string) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new ReleaseError('release_unverified', `发行包路径越界：${rel || entry.name}`);
      if (entry.isSymbolicLink()) {
        const link = await fs.readlink(full);
        const resolved = path.resolve(path.dirname(full), link);
        if (!resolved.startsWith(root + path.sep) && resolved !== root) throw new ReleaseError('release_unverified', `发行包符号链接越界：${rel}`);
      } else if (entry.isDirectory()) await walk(full);
    }
  }
  await walk(root);
}

export async function linkSharedNodeModules(releaseDir: string, sharedModules = '/app/node_modules'): Promise<void> {
  const target = path.join(releaseDir, 'node_modules');
  const existing = await fs.lstat(target).catch(() => null);
  if (existing) throw new ReleaseError('release_unverified', '发行包不得内嵌 node_modules。');
  await fs.symlink(sharedModules, target, 'dir');
  // Node resolves bare imports from each source package, so mirror the workspace's own dependency directories.
  const workspaceRoots = ['kernel', 'modules', 'executors', 'ops', 'runtime', 'surfaces'];
  for (const root of workspaceRoots) {
    const parent = path.join(releaseDir, root);
    const entries = await fs.readdir(parent, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const source = path.join('/app', root, entry.name, 'node_modules');
      if (!await fs.stat(source).then(() => true, () => false)) continue;
      const destination = path.join(parent, entry.name, 'node_modules');
      if (await fs.lstat(destination).catch(() => null)) await fs.rm(destination, { recursive: true, force: true });
      await fs.symlink(source, destination, 'dir');
    }
  }
  const directPackages = ['kernel', 'runtime/companion'];
  for (const pkg of directPackages) {
    const source = path.join('/app', pkg, 'node_modules');
    if (!await fs.stat(source).then(() => true, () => false)) continue;
    const destination = path.join(releaseDir, pkg, 'node_modules');
    if (await fs.lstat(destination).catch(() => null)) await fs.rm(destination, { recursive: true, force: true });
    await fs.symlink(source, destination, 'dir');
  }
}

export type ExtractedBundle = { dir: string; manifest: SignedReleaseManifest; metaVersion: string };

/** Verify digest before extraction, reject traversal after extraction, then verify the signed manifest and web index bytes. */
export async function extractVerifiedBundle(input: { bytes: Buffer; manifest: SignedReleaseManifest; targetDir: string; maxBytes?: number | undefined }): Promise<ExtractedBundle> {
  const maxBytes = input.maxBytes ?? 350 * 1024 * 1024;
  if (input.bytes.length > maxBytes) throw new ReleaseError('release_download_failed', `发行包超过大小上限 ${maxBytes} 字节。`);
  if (sha256(input.bytes) !== input.manifest.bundleSha256) throw new ReleaseError('release_unverified', '发行包 SHA-256 与签名清单不一致。');
  const staging = `${input.targetDir}.extracting-${process.pid}`;
  await fs.rm(staging, { recursive: true, force: true });
  await fs.rm(input.targetDir, { recursive: true, force: true });
  const archive = path.join(staging + '.tar.gz');
  try {
    await fs.writeFile(archive, input.bytes, { mode: 0o600 });
    await extractTar(archive, staging);
    await assertSafeExtractionTree(staging);
    const rawManifest = await readJson(path.join(staging, 'release-manifest.json')).catch(() => null);
    const problem = signedManifestProblem(rawManifest);
    if (problem) throw new ReleaseError('release_unverified', `包内签名清单无效（${problem}）。`);
    const packed = rawManifest as SignedReleaseManifest;
    if (packed.releaseId !== input.manifest.releaseId || packed.commitSha !== input.manifest.commitSha
      || packed.version !== input.manifest.version || packed.minSchemaVersion !== input.manifest.minSchemaVersion
      || packed.artifacts.indexHtmlSha256 !== input.manifest.artifacts.indexHtmlSha256 || packed.keyId !== input.manifest.keyId)
      throw new ReleaseError('release_unverified', '包内清单与更新源清单不一致。');
    const meta = parseReleaseMeta(await readJson(path.join(staging, 'release-meta.json')));
    if (meta.version !== packed.version || meta.minSchemaVersion !== packed.minSchemaVersion)
      throw new ReleaseError('release_unverified', 'release-meta.json 与签名清单不一致。');
    if (!isCommitSha(packed.commitSha)) throw new ReleaseError('release_unverified', 'commitSha 无效。');
    const indexSha = await sha256File(path.join(staging, 'surfaces/web/dist/index.html'));
    if (indexSha !== packed.artifacts.indexHtmlSha256) throw new ReleaseError('release_unverified', 'index.html 完整性核验失败。');
    await linkSharedNodeModules(staging);
    await fs.rename(staging, input.targetDir);
    return { dir: input.targetDir, manifest: packed, metaVersion: meta.version };
  } catch (error) {
    await fs.rm(input.targetDir, { recursive: true, force: true }).catch(() => undefined);
    if (error instanceof ReleaseError) throw error;
    throw new ReleaseError('release_unverified', error instanceof Error ? error.message : String(error));
  } finally {
    await fs.rm(archive, { force: true }).catch(() => undefined);
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

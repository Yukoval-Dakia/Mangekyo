import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type ReleaseMeta = {
  schemaVersion: number; version: string; codename: string; channel: string; minSchemaVersion: number;
  title: string; highlights: string[]; fixes: string[];
};
export type ReleaseView = {
  releaseId: string; commitSha: string; version: string; channel: string; codename: string; title: string;
  highlights: string[]; fixes: string[]; builtAt: string | null; minSchemaVersion: number;
};
export type ReleaseManifest = ReleaseView & {
  schemaVersion: 1; temporalBuildId: string;
  artifacts: { webDist: string; assetCount: number; indexHtmlSha256: string; offlineShellSha256: string; assetsManifestSha256: string };
  verification: { status: 'verified' | 'unverified'; verifiedAt: string | null; gates: Record<string, unknown> };
};
export type RunningRelease = ReleaseView & { managementMode: 'managed' | 'readonly'; source: 'manifest' | 'meta' };
export type AssetEntry = readonly [relativePath: string, sha256: string];
export type Verification =
  | { ok: true; manifest: ReleaseManifest; meta: ReleaseMeta; dist: string; assets: AssetEntry[] }
  | { ok: false; reason: string; detail: string };

export class ReleaseError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

export const moduleRepoRoot = fileURLToPath(new URL('../../', import.meta.url));
export const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
export const shortSha = (value: string) => value.replace(/^dev-/, '').slice(0, 7);
export const isCommitSha = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
/** `<semver>+<7-hex short sha>` — the only shape ever interpolated into bridge roots and Caddyfile paths. */
export const RELEASE_ID = /^\d+\.\d+\.\d+\+[0-9a-f]{7}$/;
export const isReleaseId = (value: unknown): value is string => typeof value === 'string' && RELEASE_ID.test(value);
export const assertReleaseId = (value: string) => {
  if (!isReleaseId(value)) throw new ReleaseError('invalid_request', `版本标识无效：${JSON.stringify(value).slice(0, 80)}`);
  return value;
};
export const defaultReleaseStore = () =>
  process.env.MANGEKYO_RELEASE_STORE || path.join(process.env.HOME || '/tmp', '.local/share/mangekyo/release-store');

export async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
}
export const sha256File = async (file: string) => sha256(await fs.readFile(file));

export async function listFiles(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await listFiles(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

export async function assetsManifest(dist: string): Promise<{ entries: AssetEntry[]; digest: string }> {
  const root = path.join(dist, 'assets');
  const entries: AssetEntry[] = [];
  for (const rel of await listFiles(root)) entries.push(['assets/' + rel, await sha256File(path.join(root, rel))]);
  return { entries, digest: sha256(JSON.stringify(entries)) };
}

export function parseReleaseMeta(value: unknown): ReleaseMeta {
  const meta = value as Partial<ReleaseMeta> | null;
  const text = (v: unknown) => typeof v === 'string' ? v : '';
  if (!meta || meta.schemaVersion !== 1 || !/^\d+\.\d+\.\d+$/.test(text(meta.version)) ||
    !Number.isInteger(meta.minSchemaVersion) || (meta.minSchemaVersion ?? 0) < 1)
    throw new ReleaseError('release_meta_invalid', 'release-meta.json 缺少版本号或 schema 信息。');
  return {
    schemaVersion: 1, version: meta.version!, codename: text(meta.codename), channel: text(meta.channel) || 'stable',
    minSchemaVersion: meta.minSchemaVersion!, title: text(meta.title),
    highlights: Array.isArray(meta.highlights) ? meta.highlights.filter(text) : [], fixes: Array.isArray(meta.fixes) ? meta.fixes.filter(text) : [],
  };
}

export function viewOf(manifest: ReleaseView): ReleaseView {
  const { releaseId, commitSha, version, channel, codename, title, highlights, fixes, builtAt, minSchemaVersion } = manifest;
  return { releaseId, commitSha, version, channel, codename, title, highlights, fixes, builtAt, minSchemaVersion };
}

function manifestProblem(value: unknown): string | null {
  const m = value as Partial<ReleaseManifest> | null;
  if (!m || m.schemaVersion !== 1) return 'manifest_invalid';
  if (!isCommitSha(m.commitSha) || m.releaseId !== `${m.version}+${shortSha(m.commitSha)}`) return 'manifest_invalid';
  const a = m.artifacts;
  if (!a || typeof a.webDist !== 'string' || !Number.isInteger(a.assetCount) ||
    ![a.indexHtmlSha256, a.offlineShellSha256, a.assetsManifestSha256].every(h => typeof h === 'string' && /^(?:[0-9a-f]{64})?$/.test(h)))
    return 'manifest_invalid';
  return null;
}

/** Full-byte verification of one release directory against its signed-off manifest. Never trusts status alone. */
export async function verifyRelease(releaseDir: string): Promise<Verification> {
  let raw: unknown;
  try { raw = await readJson(path.join(releaseDir, 'release-manifest.json')); }
  catch { return { ok: false, reason: 'manifest_missing', detail: releaseDir }; }
  const problem = manifestProblem(raw);
  if (problem) return { ok: false, reason: problem, detail: releaseDir };
  const manifest = raw as ReleaseManifest;
  if (manifest.verification?.status !== 'verified') return { ok: false, reason: 'release_unverified', detail: manifest.releaseId };
  let meta: ReleaseMeta;
  try { meta = parseReleaseMeta(await readJson(path.join(releaseDir, 'release-meta.json'))); }
  catch (error) { return { ok: false, reason: 'release_meta_invalid', detail: String(error) }; }
  if (meta.version !== manifest.version || meta.minSchemaVersion !== manifest.minSchemaVersion)
    return { ok: false, reason: 'manifest_meta_mismatch', detail: manifest.releaseId };
  const dist = path.join(releaseDir, manifest.artifacts.webDist);
  try {
    const index = await sha256File(path.join(dist, 'index.html'));
    const shell = await sha256File(path.join(dist, 'offline-shell.js')).catch(() => '');
    const assets = await assetsManifest(dist);
    if (index !== manifest.artifacts.indexHtmlSha256) return { ok: false, reason: 'integrity_index_mismatch', detail: manifest.releaseId };
    if (shell !== manifest.artifacts.offlineShellSha256) return { ok: false, reason: 'integrity_shell_mismatch', detail: manifest.releaseId };
    if (assets.digest !== manifest.artifacts.assetsManifestSha256 || assets.entries.length !== manifest.artifacts.assetCount)
      return { ok: false, reason: 'integrity_assets_mismatch', detail: manifest.releaseId };
    return { ok: true, manifest, meta, dist, assets: assets.entries };
  } catch (error) {
    return { ok: false, reason: 'integrity_unreadable', detail: String(error) };
  }
}

export type VersionRequest = { releaseId: string; commitSha: string; version: string };

/** Identity of the running build. Reads only files; falls back to release-meta.json and never throws. */
export async function resolveRunningRelease(env: NodeJS.ProcessEnv = process.env): Promise<RunningRelease> {
  const releaseDir = env.MANGEKYO_RELEASE_DIR || moduleRepoRoot;
  const view = (v: ReleaseView, extra: Pick<RunningRelease, 'managementMode' | 'source'>): RunningRelease => ({ ...v, ...extra });
  try {
    const raw = await readJson(path.join(releaseDir, 'release-manifest.json'));
    if (!manifestProblem(raw)) return view(raw as ReleaseManifest, { managementMode: 'managed', source: 'manifest' });
  } catch { /* readonly fallback below */ }
  try {
    const meta = parseReleaseMeta(await readJson(path.join(releaseDir, 'release-meta.json')));
    const build = env.MANGEKYO_COMMIT_SHA || env.MANGEKYO_BUILD_ID || 'local';
    return view({
      releaseId: `${meta.version}+${shortSha(build)}`, commitSha: build, version: meta.version, channel: meta.channel,
      codename: meta.codename, title: meta.title, highlights: meta.highlights, fixes: meta.fixes, builtAt: null, minSchemaVersion: meta.minSchemaVersion,
    }, { managementMode: 'readonly', source: 'meta' });
  } catch {
    return view({ releaseId: 'unknown', commitSha: 'unknown', version: 'dev', channel: 'stable', codename: '', title: '', highlights: [], fixes: [],
      builtAt: null, minSchemaVersion: 1 }, { managementMode: 'readonly', source: 'meta' });
  }
}

export async function fetchVersion(port: number, timeoutMs = 4000): Promise<(VersionRequest & { schemaVersion: number | null }) | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/system/version`, { signal: AbortSignal.timeout(timeoutMs), headers: { host: `127.0.0.1:${port}` } });
    if (!res.ok) return null;
    const body = await res.json() as Record<string, unknown>;
    const { releaseId, commitSha, version, schemaVersion } = body;
    return typeof releaseId === 'string' && typeof commitSha === 'string' && typeof version === 'string'
      ? { releaseId, commitSha, version, schemaVersion: typeof schemaVersion === 'number' ? schemaVersion : null } : null;
  } catch { return null; }
}

export const compareVersions = (a: string, b: string) => {
  const parse = (v: string) => v.split('.').map(n => Number(n));
  const [pa, pb] = [parse(a), parse(b)];
  for (const i of [0, 1, 2]) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
};

export async function atomicWriteJson(file: string, value: unknown, mode = 0o600): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const handle = await fs.open(temporary, 'w', mode);
  try { await handle.writeFile(JSON.stringify(value, null, 2) + '\n'); await handle.sync(); } finally { await handle.close(); }
  await fs.rename(temporary, file);
  await fs.chmod(file, mode);
  await fs.open(path.dirname(file), 'r').then(h => h.sync().finally(() => h.close())).catch(() => undefined);
}

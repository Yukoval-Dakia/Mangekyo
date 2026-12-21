import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

export type ReleaseMeta = {
  schemaVersion: number; version: string; codename: string; channel: string; minSchemaVersion: number;
  /** Highest installed kernel schema this build can start on. Omitted means pack-release derives it from the build itself. */
  maxSchemaVersion?: number | undefined;
  title: string; highlights: string[]; fixes: string[];
};
export type ReleaseView = {
  releaseId: string; commitSha: string; version: string; channel: string; codename: string; title: string;
  highlights: string[]; fixes: string[]; builtAt: string | null; minSchemaVersion: number;
};
export type ReleaseManifest = ReleaseView & {
  schemaVersion: 1; temporalBuildId: string;
  /** Absent on manifests packed before this field existed; verifyRelease then derives it from the release's own kernel. */
  maxSchemaVersion?: number | undefined;
  artifacts: { webDist: string; assetCount: number; indexHtmlSha256: string; offlineShellSha256: string; assetsManifestSha256: string };
  verification: { status: 'verified' | 'unverified'; verifiedAt: string | null; gates: Record<string, unknown> };
};
export type RunningRelease = ReleaseView & { managementMode: 'managed' | 'readonly'; source: 'manifest' | 'meta' };
export type AssetEntry = readonly [relativePath: string, sha256: string];
export type Verification =
  | { ok: true; manifest: ReleaseManifest; meta: ReleaseMeta; dist: string; assets: AssetEntry[]; maxSchemaVersion: number | null }
  | { ok: false; reason: string; detail: string };
export type RollbackTarget = { releaseId: string; version: string; maxSchemaVersion: number | null };
export type RollbackCompatibility = { compatible: true } | { compatible: false; code: 'rollback_schema_unknown' | 'schema_unknown' | 'rollback_schema_incompatible'; message: string };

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
  if (meta.maxSchemaVersion !== undefined && (!Number.isInteger(meta.maxSchemaVersion) || meta.maxSchemaVersion < meta.minSchemaVersion!))
    throw new ReleaseError('release_meta_invalid', 'release-meta.json 的 maxSchemaVersion 必须是不低于 minSchemaVersion 的整数。');
  return {
    schemaVersion: 1, version: meta.version!, codename: text(meta.codename), channel: text(meta.channel) || 'stable',
    minSchemaVersion: meta.minSchemaVersion!, ...(meta.maxSchemaVersion === undefined ? {} : { maxSchemaVersion: meta.maxSchemaVersion }), title: text(meta.title),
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
  if (m.maxSchemaVersion !== undefined && (!Number.isInteger(m.maxSchemaVersion) || m.maxSchemaVersion < 1
    || (typeof m.minSchemaVersion === 'number' && m.maxSchemaVersion < m.minSchemaVersion))) return 'manifest_invalid';
  const a = m.artifacts;
  if (!a || typeof a.webDist !== 'string' || !Number.isInteger(a.assetCount) ||
    ![a.indexHtmlSha256, a.offlineShellSha256, a.assetsManifestSha256].every(h => typeof h === 'string' && /^(?:[0-9a-f]{64})?$/.test(h)))
    return 'manifest_invalid';
  return null;
}

const schemaVersions = new Map<string, number | null>();
const run = promisify(execFile);
const loaderFrom = (root: string): string | null => {
  try {
    const req = createRequire(path.join(root, 'runtime/host/package.json'));
    return path.join(path.dirname(req.resolve('tsx/package.json')), 'dist/loader.mjs');
  } catch {
    return null;
  }
};

/** Resolve tsx's ESM loader from the release's runtime/host first, then this build, then bare 'tsx'. */
export function resolveTsxLoader(releaseDir: string): string {
  return loaderFrom(releaseDir) ?? loaderFrom(moduleRepoRoot) ?? 'tsx';
}
/**
 * The highest installed kernel schema a build starts on is its own migration count: `workerStorage()` refuses any
 * lower installed version. Probed through that public check (so kernel/ needs no extra export) and cached per
 * release directory, which is immutable. `null` means the build could not tell: callers must then fail closed.
 */
export async function kernelSchemaVersion(releaseDir: string): Promise<number | null> {
  const cached = schemaVersions.get(releaseDir);
  if (cached !== undefined) return cached;
  const schema = path.join(releaseDir, 'kernel/src/schema.ts');
  if (!await fs.stat(schema).then(() => true, () => false)) { schemaVersions.set(releaseDir, null); return null; }
  const script = `import { workerStorage } from ${JSON.stringify(pathToFileURL(schema).href)};
const accepts = async version => { try { await workerStorage({ query: async () => ({ rows: [{ store_id: 'schema-probe', minimum_worker_schema: 1, version }] }) }); return true; } catch { return false; } };
let high = 1; while (!(await accepts(high))) { high *= 2; if (high > 4096) throw new Error('kernel schema version not found'); }
let low = 1; while (low < high) { const mid = (low + high) >> 1; if (await accepts(mid)) high = mid; else low = mid + 1; }
console.log(low);`;
  let version: number | null = null;
  try {
    const { stdout } = await run(
      process.execPath,
      ['--import', resolveTsxLoader(releaseDir), '--input-type=module', '-e', script],
      { cwd: path.join(releaseDir, 'runtime/host'), encoding: 'utf8', timeout: 30_000 },
    );
    const parsed = Number(stdout.trim());
    if (Number.isInteger(parsed) && parsed > 0) version = parsed;
  } catch { version = null; }
  schemaVersions.set(releaseDir, version);
  return version;
}

/** A rollback may only start a build whose kernel still accepts the schema the database has reached. */
export function rollbackCompatibility(target: RollbackTarget, currentSchemaVersion: number | null): RollbackCompatibility {
  if (target.maxSchemaVersion === null)
    return { compatible: false, code: 'rollback_schema_unknown', message: `无法确认 v${target.version} 能在当前数据上启动，已阻止直接回退；如需回退请按备份恢复流程处理。` };
  if (currentSchemaVersion === null)
    return { compatible: false, code: 'schema_unknown', message: '暂时读不到当前数据格式版本，已阻止直接回退；请稍后重试，或按备份恢复流程处理。' };
  if (currentSchemaVersion > target.maxSchemaVersion)
    return { compatible: false, code: 'rollback_schema_incompatible',
      message: `当前数据格式已升级到 v${currentSchemaVersion}，v${target.version} 最高只支持 v${target.maxSchemaVersion}，无法直接回退；如需回退请按备份恢复流程处理。` };
  return { compatible: true };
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
  if (meta.maxSchemaVersion !== undefined && manifest.maxSchemaVersion !== undefined && meta.maxSchemaVersion !== manifest.maxSchemaVersion)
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
    const maxSchemaVersion = manifest.maxSchemaVersion ?? meta.maxSchemaVersion ?? await kernelSchemaVersion(releaseDir);
    return { ok: true, manifest, meta, dist, assets: assets.entries, maxSchemaVersion: maxSchemaVersion ?? null };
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
    const build = env.MANGEKYO_COMMIT_SHA?.trim() || env.MANGEKYO_BUILD_ID?.trim() || 'local';
    const builtAt = env.MANGEKYO_BUILT_AT?.trim() || null;
    return view({
      releaseId: `${meta.version}+${shortSha(build)}`, commitSha: build, version: meta.version, channel: meta.channel,
      codename: meta.codename, title: meta.title, highlights: meta.highlights, fixes: meta.fixes,
      builtAt, minSchemaVersion: meta.minSchemaVersion,
    }, { managementMode: 'readonly', source: 'meta' });
  } catch {
    return view({ releaseId: 'unknown', commitSha: 'unknown', version: 'dev', channel: 'stable', codename: '', title: '', highlights: [], fixes: [],
      builtAt: null, minSchemaVersion: 1 }, { managementMode: 'readonly', source: 'meta' });
  }
}

/**
 * Probes run inside the same privacy boundary as the server, so they may present the configured
 * access token; without it every probe would receive 401 once a token is set.
 */
export const probeAuthHeaders = (): Record<string, string> => {
  const token = process.env.MANGEKYO_ACCESS_TOKEN?.trim();
  return token ? { authorization: `Bearer ${token}` } : {};
};

/** Health outcome reported by a running build's single probe authority. */
export type HealthState = 'ok' | 'failing' | 'legacy' | 'unreachable';
export type ProbedVersion = VersionRequest & {
  schemaVersion: number | null;
  health: HealthState;
  healthCode?: string;
  healthMessage?: string;
};

const probeJson = async (url: string, timeoutMs: number, headers: Record<string, string>) => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers });
    const body = await response.json().catch(() => null) as Record<string, unknown> | null;
    return { status: response.status, body };
  } catch {
    return null;
  }
};

export async function fetchVersion(port: number, timeoutMs = 4000): Promise<ProbedVersion | null> {
  const base = `http://127.0.0.1:${port}`;
  const headers = { host: `127.0.0.1:${port}`, ...probeAuthHeaders() };
  const version = await probeJson(`${base}/api/system/version`, timeoutMs, headers);
  const { releaseId, commitSha, version: versionName } = version?.body ?? {};
  if (!version || version.status < 200 || version.status >= 300) return null;
  if (!(typeof releaseId === 'string' && typeof commitSha === 'string' && typeof versionName === 'string')) return null;
  // Schema and health live on /api/system/health; a legacy build without that route is probed by identity only.
  const health = await probeJson(`${base}/api/system/health`, Math.min(timeoutMs, 2000), headers);
  const schema = health?.body?.schema as { applied?: unknown } | undefined;
  const reason = health?.body?.reason as { code?: unknown; message?: unknown } | undefined;
  const state: HealthState = !health ? 'unreachable'
    : health.status === 404 ? 'legacy'
      : health.status >= 200 && health.status < 300 && health.body?.ok === true ? 'ok' : 'failing';
  const schemaVersion = typeof schema?.applied === 'number' ? schema.applied
    : typeof version.body?.schemaVersion === 'number' ? version.body.schemaVersion : null;
  return {
    releaseId, commitSha, version: versionName, schemaVersion, health: state,
    ...(typeof reason?.code === 'string' ? { healthCode: reason.code } : {}),
    ...(typeof reason?.message === 'string' ? { healthMessage: reason.message } : {}),
  };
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

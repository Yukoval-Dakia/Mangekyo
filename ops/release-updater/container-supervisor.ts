import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync as import_node_fs_closeSync, existsSync, openSync as fsSyncOpen, promises as fs } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  chooseFeedCandidate, extractVerifiedBundle, fetchBytesBounded, fetchReleaseFeed, assertFeedUrl,
  type SignedReleaseManifest,
} from './bundle.ts';
import {
  compareVersions, defaultReleaseStore, fetchVersion, isCommitSha, ReleaseError, rollbackCompatibility, sha256,
} from './manifest.ts';
import {
  emptyRegistry, publicRegistry, readRegistry, readUpdateState, reconcileImageAuthority, releaseDirFor, socketPath,
  writeRegistry, writeUpdateState, type Registry, type Rejection,
} from './state.ts';
import { listenUds, type UdsHandler } from './uds-server.ts';

export type SupervisorConfig = {
  store?: string | undefined;
  bootstrapDir?: string | undefined;
  port?: number | undefined;
  healthTimeoutMs?: number | undefined;
  stopTimeoutMs?: number | undefined;
  maxBundleBytes?: number | undefined;
};
type ChildHandle = { child: ChildProcess; releaseId: string; dir: string; stopped: boolean; intentionalStop: boolean };
type Availability = { releaseId: string; version: string; title: string; highlights: string[] };

const BOOTSTRAP_ID = 'bootstrap';
const RESTING = ['idle', 'ready_to_reload', 'rolled_back', 'failed'];

function supervisorReleaseId(manifest: Pick<SignedReleaseManifest, 'releaseId'> | null | undefined): string {
  return manifest?.releaseId ?? BOOTSTRAP_ID;
}

async function pathExists(file: string): Promise<boolean> {
  return fs.stat(file).then(() => true, () => false);
}

async function readCurrentLink(store: string): Promise<string | null> {
  const current = path.join(store, 'current');
  try {
    const link = await fs.readlink(current);
    return path.resolve(path.dirname(current), link);
  } catch {
    return null;
  }
}

async function atomicSymlink(target: string, link: string): Promise<void> {
  const temporary = `${link}.tmp-${process.pid}`;
  await fs.rm(temporary, { force: true });
  await fs.symlink(target, temporary, 'dir');
  await fs.rename(temporary, link);
}

function childEnv(releaseDir: string, port: number, extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('MANGEKYO_CONTAINER_')) env[key] = value;
  }
  return {
    ...env,
    ...extra,
    MANGEKYO_PROCESS: 'studio',
    MANGEKYO_RELEASE_DIR: releaseDir,
    MANGEKYO_RELEASE_STORE: extra.MANGEKYO_RELEASE_STORE ?? process.env.MANGEKYO_RELEASE_STORE ?? defaultReleaseStore(),
    MANGEKYO_PORT: String(port),
    MANGEKYO_HOST: env.MANGEKYO_HOST ?? '0.0.0.0',
    NODE_PATH: '/app/node_modules' + (env.NODE_PATH ? `:${env.NODE_PATH}` : ''),
  };
}

export function createContainerSupervisor(config: SupervisorConfig = {}) {
  const store = config.store ?? process.env.MANGEKYO_RELEASE_STORE ?? defaultReleaseStore();
  const bootstrapDir = config.bootstrapDir ?? process.env.MANGEKYO_BOOTSTRAP_DIR ?? '/app';
  const port = config.port ?? Number(process.env.MANGEKYO_PORT || 4317);
  const healthTimeoutMs = config.healthTimeoutMs ?? Number(process.env.MANGEKYO_SUPERVISOR_HEALTH_TIMEOUT_MS || 45_000);
  const stopTimeoutMs = config.stopTimeoutMs ?? Number(process.env.MANGEKYO_SUPERVISOR_STOP_TIMEOUT_MS || 15_000);
  const maxBundleBytes = config.maxBundleBytes ?? Number(process.env.MANGEKYO_UPDATE_MAX_BUNDLE_BYTES || 350 * 1024 * 1024);
  let current: ChildHandle | null = null;
  let operation: Promise<unknown> | null = null;
  let shuttingDown = false;
  let restarting = false;
  const recentCrashes: number[] = [];

  async function ensureStoreLayout() {
    await fs.mkdir(path.join(store, 'releases'), { recursive: true });
    await fs.mkdir(path.join(store, 'logs'), { recursive: true });
    const bootstrapLink = path.join(store, 'bootstrap');
    if (!await pathExists(bootstrapLink)) await fs.symlink(bootstrapDir, bootstrapLink, 'dir').catch(() => undefined);
    const imageCommit = process.env.MANGEKYO_COMMIT_SHA?.trim();
    const registry = await reconcileImageAuthority(store, await readRegistry(store), imageCommit);
    // A handoff removes the stale managed `current`; the new image must become the bootstrap target.
    if (!await pathExists(path.join(store, 'current'))) await atomicSymlink(bootstrapLink, path.join(store, 'current'));
    if (!registry.activeReleaseId) {
      const meta = await readJsonMaybe(path.join(bootstrapDir, 'release-meta.json')) as { version?: string; title?: string; highlights?: string[]; minSchemaVersion?: number } | null;
      const commitSha = process.env.MANGEKYO_COMMIT_SHA && isCommitSha(process.env.MANGEKYO_COMMIT_SHA)
        ? process.env.MANGEKYO_COMMIT_SHA
        : sha256(JSON.stringify({ bootstrap: true, version: meta?.version ?? 'dev' }));
      const version = meta?.version ?? '0.0.0';
      const releaseId = `${version}+${commitSha.slice(0, 7)}`;
      registry.activeReleaseId = releaseId;
      registry.releases[releaseId] = {
        releaseId, commitSha, version, channel: 'stable', builtAt: new Date().toISOString(), title: meta?.title ?? '容器初始版本',
        managementMode: 'managed', manifestPath: null, verification: { status: 'verified', verifiedAt: new Date().toISOString() },
      };
      if (imageCommit && isCommitSha(imageCommit)) registry.bootstrapCommitSha = imageCommit;
      await writeRegistry(store, registry);
      await writeUpdateState(store, { currentReleaseId: releaseId, status: 'idle', step: null });
    }
  }

  async function readJsonMaybe(file: string): Promise<unknown> {
    try { return JSON.parse(await fs.readFile(file, 'utf8')) as unknown; } catch { return null; }
  }

  async function activeReleaseDir(registry?: Registry): Promise<string> {
    const currentLink = await readCurrentLink(store);
    if (currentLink) return currentLink;
    const state = registry ?? await readRegistry(store);
    const active = state.activeReleaseId ? state.releases[state.activeReleaseId] : undefined;
    return active && isCommitSha(active.commitSha) ? releaseDirFor(store, active.commitSha) : path.join(store, 'bootstrap');
  }

  function spawnStudio(releaseDir: string, releaseId: string): ChildHandle {
    const logFile = path.join(store, 'logs', `studio-${Date.now()}-${Math.random().toString(16).slice(2)}.log`);
    const env = childEnv(releaseDir, port, { MANGEKYO_RELEASE_STORE: store });
    const out = fsSyncOpen(logFile, 'a');
    const child = spawn(process.execPath, ['--import', '/app/node_modules/.pnpm/node_modules/tsx/dist/loader.mjs', 'server.ts'], {
      cwd: path.join(releaseDir, 'runtime/host'),
      env,
      detached: true,
      stdio: ['ignore', out, out],
    });
    import_node_fs_closeSync(out);
    const handle: ChildHandle = { child, releaseId, dir: releaseDir, stopped: false, intentionalStop: false };
    child.once('error', error => {
      handle.stopped = true;
      console.error(JSON.stringify({ op: 'child_spawn_error', releaseId, message: error.message }));
      // A spawn failure is a crash like any other: feed it into the same restart chain instead of going silent.
      if (current === handle && !handle.intentionalStop && !shuttingDown) void unexpectedChildExit(handle, null, null, error.message);
    });
    child.once('exit', (code, signal) => {
      handle.stopped = true;
      console.log(JSON.stringify({ op: 'child_exit', releaseId, code, signal }));
      if (current === handle && !handle.intentionalStop && !shuttingDown) void unexpectedChildExit(handle, code, signal);
    });
    return handle;
  }

  async function probeHealthy(expected?: { releaseId?: string | undefined; commitSha?: string | undefined }, timeoutMs = healthTimeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let last = '未启动';
    while (Date.now() < deadline) {
      const version = await fetchVersion(port, 1500);
      if (version) {
        const releaseMatches = !expected?.releaseId || expected.releaseId === BOOTSTRAP_ID || version.releaseId === expected.releaseId;
        const commitMatches = !expected?.commitSha || version.commitSha === expected.commitSha;
        if (releaseMatches && commitMatches && (version.health === 'ok' || version.health === 'legacy')) return version;
        if (releaseMatches && commitMatches) last = `健康探针 ${version.healthCode ?? version.health}`;
        else last = `身份为 ${version.releaseId}`;
      } else last = 'HTTP 未就绪';
      if (current?.stopped) throw new ReleaseError('slot_start_failed', `新版 Studio 启动后退出（${current.child.exitCode ?? '未知'}）。`);
      await delay(500);
    }
    throw new ReleaseError('slot_unhealthy', `Studio 未在 ${Math.round(timeoutMs / 1000)} 秒内健康：${last}`);
  }


  async function probeProcessHealthy(handle: ChildHandle, expected?: { releaseId?: string | undefined; commitSha?: string | undefined }, timeoutMs = healthTimeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let last = '未启动';
    while (Date.now() < deadline) {
      const version = await fetchVersion(port, 1500);
      if (version) {
        const releaseMatches = !expected?.releaseId || expected.releaseId === BOOTSTRAP_ID || version.releaseId === expected.releaseId;
        const commitMatches = !expected?.commitSha || version.commitSha === expected.commitSha;
        if (releaseMatches && commitMatches && (version.health === 'ok' || version.health === 'legacy')) return version;
        if (releaseMatches && commitMatches) last = `健康探针 ${version.healthCode ?? version.health}`;
        else last = `身份为 ${version.releaseId}`;
      } else last = 'HTTP 未就绪';
      if (handle.stopped) throw new ReleaseError('slot_start_failed', `新版 Studio 启动后退出（${handle.child.exitCode ?? '未知'}）。`);
      await delay(500);
    }
    console.log(JSON.stringify({ op: 'health_timeout', releaseId: handle.releaseId, last, childStopped: handle.stopped, exitCode: handle.child.exitCode }));
    throw new ReleaseError('slot_unhealthy', `Studio 未在 ${Math.round(timeoutMs / 1000)} 秒内健康：${last}`);
  }

  async function stopChild(handle: ChildHandle | null, timeoutMs = stopTimeoutMs): Promise<void> {
    if (!handle || handle.stopped) return;
    handle.intentionalStop = true;
    const pid = handle.child.pid;
    if (!pid) return;
    console.log(JSON.stringify({ op: 'stop_child', releaseId: handle.releaseId, pid }));
    const exited = new Promise<void>(done => handle.child.once('exit', () => { handle.stopped = true; done(); }));
    try { process.kill(-pid, 'SIGTERM'); } catch { try { handle.child.kill('SIGTERM'); } catch { /* already gone */ } }
    // Studio may keep open SSE/DB handles after SIGTERM; once the grace period expires,
    // force the exact child PID (not merely its process group) so PID 1 always reaps it.
    await Promise.race([exited, delay(Math.min(timeoutMs, 3000))]);
    if (!handle.stopped) {
      console.log(JSON.stringify({ op: 'kill_child', releaseId: handle.releaseId, pid }));
      try { process.kill(-pid, 'SIGKILL'); } catch { /* group already gone */ }
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      await Promise.race([exited, delay(2000)]);
    }
  }

  async function startInitialChild() {
    const registry = await readRegistry(store);
    const dir = await activeReleaseDir(registry);
    const releaseId = registry.activeReleaseId ?? BOOTSTRAP_ID;
    current = spawnStudio(dir, releaseId);
    try {
      await probeHealthy(undefined, healthTimeoutMs);
      const state = await readUpdateState(store);
      if (state.lastError?.code === 'studio_exited') {
        await writeUpdateState(store, { status: 'idle', step: null, lastError: null, currentReleaseId: releaseId });
      }
    } catch (error) {
      console.error(JSON.stringify({ op: 'initial_healthcheck_failed', message: error instanceof Error ? error.message : String(error) }));
    }
  }

  async function unexpectedChildExit(handle: ChildHandle, code: number | null, signal: NodeJS.Signals | null, spawnError?: string) {
    if (shuttingDown || operation || restarting || current !== handle) return;
    const state = await readUpdateState(store);
    if (!RESTING.includes(state.status)) return;
    restarting = true;
    try {
      const now = Date.now();
      while (recentCrashes.length > 0 && now - recentCrashes[0]! > 60_000) recentCrashes.shift();
      recentCrashes.push(now);
      const attempt = recentCrashes.length;
      await writeUpdateState(store, {
        status: 'failed', step: null,
        lastError: { code: 'studio_exited', message: `运行中的 Studio 异常退出（${handle.releaseId}，code=${code ?? 'null'}，signal=${signal ?? 'none'}${spawnError ? `，spawn error: ${spawnError}` : ''}），监管器正在自动拉起（第 ${attempt} 次）。` },
      }).catch(() => undefined);
      const registry = await readRegistry(store);
      if (attempt >= 3 && registry.previousReleaseId && registry.previousReleaseId !== registry.activeReleaseId) {
        console.log(JSON.stringify({ op: 'child_crash_loop_auto_rollback', from: handle.releaseId, to: registry.previousReleaseId, attempt }));
        restarting = false;
        await rollback({}).catch(error => {
          console.error(JSON.stringify({ op: 'child_auto_rollback_failed', message: error instanceof Error ? error.message : String(error) }));
        });
        return;
      }
      const delayMs = Math.min(15_000, 1000 * 2 ** (attempt - 1));
      console.log(JSON.stringify({ op: 'child_auto_restart', releaseId: handle.releaseId, attempt, delayMs }));
      await delay(delayMs);
      if (shuttingDown || operation || current !== handle) return;
      const dir = await activeReleaseDir(registry);
      const releaseId = registry.activeReleaseId ?? BOOTSTRAP_ID;
      const next = spawnStudio(dir, releaseId);
      current = next;
      await probeProcessHealthy(next, undefined, healthTimeoutMs);
      await writeUpdateState(store, { status: 'idle', step: null, lastError: null, currentReleaseId: releaseId }).catch(() => undefined);
      console.log(JSON.stringify({ op: 'child_auto_restart_healthy', releaseId, attempt }));
    } catch (error) {
      console.error(JSON.stringify({ op: 'child_auto_restart_failed', releaseId: handle.releaseId, message: error instanceof Error ? error.message : String(error) }));
    } finally {
      restarting = false;
      if (!shuttingDown && !operation && current && current !== handle && current.stopped && !current.intentionalStop) {
        void unexpectedChildExit(current, current.child.exitCode, current.child.signalCode);
      }
    }
  }

  async function resolveLocalCandidate(registry: Registry): Promise<{ manifest: SignedReleaseManifest; local: true } | null> {
    const active = registry.activeReleaseId ? registry.releases[registry.activeReleaseId] : undefined;
    const entries = Object.values(registry.releases)
      .filter(item => item.releaseId !== registry.activeReleaseId && item.verification.status === 'verified' && isCommitSha(item.commitSha))
      .filter(item => !active || compareVersions(item.version, active.version) > 0)
      .sort((a, b) => compareVersions(b.version, a.version) || b.builtAt.localeCompare(a.builtAt));
    for (const entry of entries) {
      const raw = await readJsonMaybe(path.join(releaseDirFor(store, entry.commitSha), 'release-manifest.json')) as SignedReleaseManifest | null;
      if (raw) return { manifest: raw, local: true };
    }
    return null;
  }

  async function findCandidate(registry: Registry) {
    const feedUrl = process.env.MANGEKYO_UPDATE_FEED_URL;
    const currentVersion = registry.activeReleaseId ? registry.releases[registry.activeReleaseId]?.version ?? '0.0.0' : '0.0.0';
    let rejection: Rejection | null = null;
    if (feedUrl) {
      try {
        const feed = await fetchReleaseFeed(feedUrl);
        const { candidate, rejection: feedRejection } = chooseFeedCandidate(feed, currentVersion);
        if (candidate) return { candidate, local: false as const, rejection: feedRejection };
        rejection = feedRejection;
      } catch (error) {
        rejection = {
          releaseId: 'feed', reason: error instanceof ReleaseError ? error.code : 'release_download_failed',
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    }
    // A feed that explicitly rejects its newest candidate must fail closed: a stale staged bundle
    // must never mask base-image or signature incompatibility reported by the authoritative feed.
    if (feedUrl && rejection) return { candidate: null, local: false as const, rejection };
    const local = await resolveLocalCandidate(registry);
    return local ? { candidate: local.manifest, local: true as const, rejection } : { candidate: null, local: false as const, rejection };
  }

  async function statusPayload() {
    const registry = await readRegistry(store);
    return {
      ok: true,
      authority: 'container-supervisor',
      state: await readUpdateState(store),
      registry: publicRegistry(registry),
      rollback: await rollbackInfo(registry),
      supervisor: { mode: 'container', sockless: true, childPid: current?.child.pid ?? null, childReleaseId: current?.releaseId ?? null },
    };
  }

  async function rollbackInfo(registry: Registry) {
    const previous = registry.previousReleaseId ? registry.releases[registry.previousReleaseId] : undefined;
    if (!previous) return { targetReleaseId: null, version: null, maxSchemaVersion: null, source: null };
    let maxSchemaVersion = previous.maxSchemaVersion ?? null;
    if (maxSchemaVersion === null && isCommitSha(previous.commitSha)) {
      const manifest = await readJsonMaybe(path.join(releaseDirFor(store, previous.commitSha), 'release-manifest.json')) as { maxSchemaVersion?: number } | null;
      maxSchemaVersion = typeof manifest?.maxSchemaVersion === 'number' ? manifest.maxSchemaVersion : null;
    }
    return { targetReleaseId: previous.releaseId, version: previous.version, maxSchemaVersion, source: maxSchemaVersion === null ? null : 'registry' };
  }

  async function check() {
    return serialize('check', async () => {
      await writeUpdateState(store, { status: 'checking', step: 'checking', rejected: null, available: null });
      const registry = await readRegistry(store);
      let available: Availability | null = null;
      let rejection: Rejection | null = null;
      try {
        const found = await findCandidate(registry);
        available = found.candidate
          ? { releaseId: found.candidate.releaseId, version: found.candidate.version, title: found.candidate.title, highlights: found.candidate.highlights }
          : null;
        rejection = available ? null : found.rejection;
      } catch (error) {
        rejection = {
          releaseId: 'check', reason: error instanceof ReleaseError ? error.code : 'release_unverified',
          detail: error instanceof Error ? error.message : String(error),
        };
      }
      const state = await writeUpdateState(store, { status: 'idle', step: null, available, rejected: rejection, currentReleaseId: registry.activeReleaseId });
      return { ok: true, authority: 'container-supervisor', state, available, rejected: rejection, registry: publicRegistry(registry), rollback: await rollbackInfo(registry) };
    });
  }

  async function serialize<T>(name: string, run: () => Promise<T>): Promise<T> {
    if (operation) {
      if (name === 'status') return run();
      throw new ReleaseError('update_in_progress', '另一个更新操作正在进行。');
    }
    const promise = run();
    operation = promise.catch(() => undefined);
    try { return await promise; } finally { operation = null; }
  }

  async function downloadCandidate(manifest: SignedReleaseManifest): Promise<Buffer> {
    const source = manifest.bundleUrl ?? process.env.MANGEKYO_UPDATE_BUNDLE_URL;
    if (!source) throw new ReleaseError('invalid_request', '更新清单没有发行包下载地址。');
    const url = assertFeedUrl(new URL(source, process.env.MANGEKYO_UPDATE_FEED_URL ?? 'https://invalid.local/').href);
    return fetchBytesBounded(url, maxBundleBytes, 60_000);
  }

  async function registerExtracted(manifest: SignedReleaseManifest) {
    const registry = await readRegistry(store);
    registry.releases[manifest.releaseId] = {
      releaseId: manifest.releaseId, commitSha: manifest.commitSha, version: manifest.version, channel: manifest.channel,
      builtAt: manifest.builtAt ?? new Date().toISOString(), title: manifest.title, managementMode: 'managed', manifestPath: path.relative(store, path.join(releaseDirFor(store, manifest.commitSha), 'release-manifest.json')),
      maxSchemaVersion: manifest.maxSchemaVersion ?? null, verification: { status: 'verified', verifiedAt: new Date().toISOString(), gates: { ed25519: manifest.keyId } },
    };
    await writeRegistry(store, registry);
  }

  async function switchChild(target: { releaseId: string; commitSha?: string | undefined; dir: string }, direction: 'apply' | 'rollback') {
    const snapshotRegistry = await readRegistry(store);
    const previousHandle = current;
    const previousReleaseId = snapshotRegistry.activeReleaseId;
    await writeUpdateState(store, {
      status: 'staging', step: 'staging', direction, targetReleaseId: target.releaseId, currentReleaseId: previousReleaseId, lastError: null,
    });
    await writeUpdateState(store, { status: 'switching', step: 'switching' });
    await stopChild(previousHandle);
    console.log(JSON.stringify({ op: 'switch_child', from: previousReleaseId, to: target.releaseId }));
    const staged = spawnStudio(target.dir, target.releaseId);
    try {
      await writeUpdateState(store, { status: 'verifying', step: 'verifying' });
      current = staged;
      await probeProcessHealthy(staged, { releaseId: target.releaseId, commitSha: target.commitSha ?? undefined }, healthTimeoutMs);
      await atomicSymlink(target.dir, path.join(store, 'current'));
      const registry = await readRegistry(store);
      await writeRegistry(store, {
        ...registry,
        activeReleaseId: target.releaseId,
        // Both directions preserve the exact last-known-good slot the supervisor can restore:
        // apply remembers the incumbent; rollback clears the chain because the target is now active.
        previousReleaseId: direction === 'apply' ? previousReleaseId : null,
      });
      await writeUpdateState(store, {
        status: direction === 'rollback' ? 'rolled_back' : 'ready_to_reload', step: null, currentReleaseId: target.releaseId,
        targetReleaseId: null, available: null, rejected: null,
        gates: { probe: { releaseId: target.releaseId, commitSha: target.commitSha ?? undefined }, sockless: true },
      });
      return { ok: true };
    } catch (error) {
      await stopChild(staged);
      const code = error instanceof ReleaseError ? error.code : 'update_failed';
      const message = error instanceof Error ? error.message : String(error);
      let recovered = false;
      if (direction === 'apply' && previousHandle && !previousHandle.stopped) {
        current = previousHandle;
        recovered = true;
      } else if (direction === 'apply' && previousHandle) {
        // The old child had already been asked to stop or died; restart the last-known-good slot before reporting failure.
        try {
          const dir = await activeReleaseDir(snapshotRegistry);
          current = spawnStudio(dir, previousReleaseId ?? BOOTSTRAP_ID);
          await probeHealthy({ releaseId: previousReleaseId ?? BOOTSTRAP_ID }, healthTimeoutMs);
          recovered = true;
        } catch { /* original error is more useful */ }
      }
      await writeUpdateState(store, {
        status: direction === 'apply' && recovered ? 'rolled_back' : 'failed', step: null, targetReleaseId: null,
        lastError: { code, message },
      });
      console.error(JSON.stringify({ op: 'switch_child_failed', direction, code, message, from: previousReleaseId ?? null, to: target.releaseId }));
      throw error;
    }
  }

  async function prepareCandidate(candidate: SignedReleaseManifest): Promise<string> {
    const targetDir = releaseDirFor(store, candidate.commitSha);
    const marker = path.join(targetDir, '.bundle-complete');
    if (existsSync(marker)) return targetDir;
    const bytes = await downloadCandidate(candidate);
    await fs.rm(targetDir, { recursive: true, force: true });
    const extracted = await extractVerifiedBundle({ bytes, manifest: candidate, targetDir, maxBytes: maxBundleBytes });
    console.log(JSON.stringify({ op: 'bundle_extracted', releaseId: candidate.releaseId, kernelModules: await fs.readlink(path.join(extracted.dir, 'kernel/node_modules')).catch(() => null) }));
    await fs.writeFile(marker, JSON.stringify({ releaseId: candidate.releaseId, bundleSha256: candidate.bundleSha256 }), { mode: 0o600 });
    return extracted.dir;
  }

  async function apply(request: Record<string, unknown>) {
    return serialize('apply', async () => {
      const requestId = typeof request.requestId === 'string' ? request.requestId : `container-${Date.now()}`;
      if (!/^[A-Za-z0-9-]{8,80}$/.test(requestId)) throw new ReleaseError('invalid_request', 'requestId 无效。');
      const state = await readUpdateState(store);
      if (!RESTING.includes(state.status)) throw new ReleaseError('update_in_progress', '另一个更新操作正在进行。');
      const registry = await readRegistry(store);
      const found = await findCandidate(registry);
      const wanted = typeof request.releaseId === 'string' ? request.releaseId : found.candidate?.releaseId;
      const candidate = wanted && found.candidate?.releaseId === wanted ? found.candidate : null;
      if (!candidate) {
        const rejection = found.rejection;
        if (rejection) throw new ReleaseError(rejection.reason, rejection.detail ?? rejection.reason);
        throw new ReleaseError('invalid_request', '没有可用的更新。');
      }
      const active = registry.activeReleaseId ? registry.releases[registry.activeReleaseId] : undefined;
      if (active && compareVersions(candidate.version, active.version) <= 0)
        throw new ReleaseError('not_an_upgrade', `${candidate.releaseId} 不比当前版本新。`);
      await writeUpdateState(store, {
        status: 'checking', step: 'checking', direction: 'apply', targetReleaseId: candidate.releaseId, currentReleaseId: registry.activeReleaseId,
        lastRequest: { id: requestId, op: 'apply', releaseId: candidate.releaseId, at: new Date().toISOString() }, lastError: null,
      });
      const dir = await prepareCandidate(candidate);
      await registerExtracted(candidate);
      return switchChild({ releaseId: candidate.releaseId, commitSha: candidate.commitSha, dir }, 'apply');
    });
  }

  async function rollback(request: Record<string, unknown>) {
    return serialize('rollback', async () => {
      const registry = await readRegistry(store);
      const targetId = typeof request.targetReleaseId === 'string' ? request.targetReleaseId : registry.previousReleaseId;
      if (!targetId) throw new ReleaseError('invalid_request', '没有可回退的上一版本。');
      const target = registry.releases[targetId];
      if (!target) throw new ReleaseError('release_not_registered', `未登记的版本：${targetId}`);
      const info = await rollbackInfo(registry);
      const live = await fetchVersion(port, 2000).catch(() => null);
      const guard = rollbackCompatibility({ releaseId: targetId, version: target.version, maxSchemaVersion: info.maxSchemaVersion }, live?.schemaVersion ?? null);
      if (!guard.compatible) throw new ReleaseError(guard.code, guard.message);
      const dir = isCommitSha(target.commitSha) ? releaseDirFor(store, target.commitSha) : path.join(store, 'bootstrap');
      if (!existsSync(dir)) throw new ReleaseError('release_not_registered', `回退目标文件不存在：${targetId}`);
      return switchChild({ releaseId: targetId, commitSha: isCommitSha(target.commitSha) ? target.commitSha : undefined, dir }, 'rollback');
    });
  }

  const handler: UdsHandler = async request => {
    switch (request.op) {
      case 'status': return statusPayload();
      case 'check': return { ...(await check()), ...(await statusPayload()) };
      case 'apply': return apply(request);
      case 'rollback': return rollback(request);
      default: throw new ReleaseError('invalid_request', '未知操作。');
    }
  };

  async function shutdown(signal: string) {
    shuttingDown = true;
    console.log(JSON.stringify({ op: 'shutdown', signal }));
    await stopChild(current);
    process.exit(0);
  }

  return {
    handler,
    async listen() {
      await ensureStoreLayout();
      const server = await listenUds(socketPath(store), handler);
      process.once('SIGTERM', () => void shutdown('SIGTERM'));
      process.once('SIGINT', () => void shutdown('SIGINT'));
      await startInitialChild();
      console.log(JSON.stringify({ op: 'container_supervisor_listening', socket: socketPath(store), pid: process.pid, port }));
      return server;
    },
    stop: () => stopChild(current),
    paths: { store, bootstrapDir, current: path.join(store, 'current') },
  };
}

export async function runContainerSupervisor(config: SupervisorConfig = {}) {
  await createContainerSupervisor(config).listen();
}

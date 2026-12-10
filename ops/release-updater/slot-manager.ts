import { spawn, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fetchVersion, probeAuthHeaders, ReleaseError, sha256, type ReleaseManifest } from './manifest.ts';
import type { SlotId } from './state.ts';

export type SlotProcess = { slot: SlotId; role: 'web' | 'worker'; pid: number | null; label?: string | undefined };
export type SlotAdapter = {
  start(input: { slot: SlotId; role: 'web' | 'worker'; releaseDir: string; manifest: ReleaseManifest; env: Record<string, string>; port: number }): Promise<SlotProcess>;
  stop(process: SlotProcess): Promise<void>;
};

const safeEnvKeys = ['HOME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'MANGEKYO_DATABASE_URL', 'MANGEKYO_DATABASE_SCHEMA',
  'TEMPORAL_ADDRESS', 'TEMPORAL_NAMESPACE', 'MANGEKYO_TASK_QUEUE', 'MANGEKYO_ALLOWED_HOSTS'];
export const slotEnv = (input: { role: 'web' | 'worker'; port: number; manifest: ReleaseManifest; releaseDir: string; store: string; hosts: string }) => {
  const env: Record<string, string> = {};
  for (const key of safeEnvKeys) if (process.env[key] !== undefined) env[key] = process.env[key]!;
  return {
    ...env, MANGEKYO_PROCESS: input.role, MANGEKYO_BUILD_ID: input.manifest.temporalBuildId, MANGEKYO_ACTIVATE_LOCAL_BUILD: '0',
    MANGEKYO_HOST: '127.0.0.1', MANGEKYO_RELEASE_DIR: input.releaseDir, MANGEKYO_RELEASE_STORE: input.store,
    ...(input.role === 'web' ? { MANGEKYO_PORT: String(input.port), MANGEKYO_ALLOWED_HOSTS: [input.hosts, `127.0.0.1:${input.port}`, `localhost:${input.port}`, `[::1]:${input.port}`].join(',') } : {}),
  };
};

export const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
export async function terminatePid(pid: number, timeoutMs = 8000) {
  if (!pidAlive(pid)) return;
  try { process.kill(-pid, 'SIGTERM'); } catch { process.kill(pid, 'SIGTERM'); }
  const deadline = Date.now() + timeoutMs;
  while (pidAlive(pid) && Date.now() < deadline) await delay(150);
  if (pidAlive(pid)) { try { process.kill(-pid, 'SIGKILL'); } catch { process.kill(pid, 'SIGKILL'); } }
}
export const slotPidFile = (store: string, slot: SlotId, role: string) => path.join(store, 'slots', `${slot}-${role}.pid`);
export const readSlotPid = async (store: string, slot: SlotId, role: string) =>
  Number(await fs.readFile(slotPidFile(store, slot, role), 'utf8').catch(() => '0'));

/** Isolated rehearsals: detached child processes recorded under <store>/slots. Never touches launchd. */
export const processAdapter = (store: string): SlotAdapter => ({
  async start(input) {
    const logs = path.join(store, 'logs');
    await fs.mkdir(logs, { recursive: true });
    await fs.mkdir(path.join(store, 'slots'), { recursive: true });
    const log = await fs.open(path.join(logs, `slot-${input.slot}-${input.role}.log`), 'a');
    const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
      cwd: path.join(input.releaseDir, 'runtime/host'), env: input.env, detached: true, stdio: ['ignore', log.fd, log.fd],
    });
    // An unhandled 'error' event would crash the daemon; record it and fail this slot start instead.
    const spawnFailure: { error: Error | null } = { error: null };
    child.once('error', error => { spawnFailure.error = error; });
    const exited = new Promise<void>(done => child.once('exit', () => done()));
    child.unref();
    await log.close();
    await Promise.race([exited, delay(1500)]);
    if (spawnFailure.error) throw new ReleaseError('slot_start_failed', `${input.slot}/${input.role} 启动失败：${spawnFailure.error.message}`);
    if (child.exitCode !== null || child.pid === undefined) throw new ReleaseError('slot_start_failed', `${input.slot}/${input.role} 启动即退出（${child.exitCode}）。`);
    await fs.writeFile(path.join(store, 'slots', `${input.slot}-${input.role}.pid`), String(child.pid));
    return { slot: input.slot, role: input.role, pid: child.pid };
  },
  async stop(process_) {
    const pid = process_.pid ?? await readSlotPid(store, process_.slot, process_.role);
    if (pid > 0) await terminatePid(pid);
    await fs.rm(slotPidFile(store, process_.slot, process_.role), { force: true });
  },
});

const launchctl = (args: string[]) => {
  const result = spawnSync('launchctl', args, { encoding: 'utf8' });
  if (result.status !== 0) throw new ReleaseError('launchctl_failed', `launchctl ${args[0]} 失败：${(result.stderr || result.stdout).trim().slice(0, 200)}`);
};
const xmlEscape = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const plist = (label: string, args: string[], env: Record<string, string>, log: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key><array>${args.map(arg => `<string>${xmlEscape(arg)}</string>`).join('')}</array>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${xmlEscape(k)}</key><string>${xmlEscape(v)}</string>`).join('')}</dict>
  <key>KeepAlive</key><true/><key>RunAtLoad</key><true/><key>ThrottleInterval</key><integer>3</integer>
  <key>StandardOutPath</key><string>${xmlEscape(log)}</string><key>StandardErrorPath</key><string>${xmlEscape(log)}</string>
</dict></plist>
`;

/** Production: one launchd job per slot role, reusing the store's run-studio.py convention. */
export const launchdAdapter = (store: string): SlotAdapter => {
  const domain = `gui/${process.getuid?.() ?? 501}`;
  const dir = path.join(store, 'launchd');
  const paths = (slot: SlotId, role: string) => {
    const label = `local.mangekyo.release.${role}.${slot}`;
    return { label, file: path.join(dir, label + '.plist'), log: path.join(store, 'logs', `slot-${slot}-${role}.log`) };
  };
  return {
    async start(input) {
      await fs.mkdir(dir, { recursive: true });
      await fs.mkdir(path.join(store, 'logs'), { recursive: true });
      const { label, file, log } = paths(input.slot, input.role);
      const args = [process.env.MANGEKYO_PYTHON_BIN || 'python3', path.join(store, 'run-studio.py'), input.role, input.manifest.commitSha, input.manifest.temporalBuildId, ...(input.role === 'web' ? [String(input.port)] : [])];
      await fs.writeFile(file, plist(label, args, { HOME: process.env.HOME ?? '', PATH: process.env.PATH ?? '/usr/bin:/bin' }, log));
      spawnSync('launchctl', ['bootout', `${domain}/${label}`]);
      launchctl(['bootstrap', domain, file]);
      return { slot: input.slot, role: input.role, pid: null, label };
    },
    async stop(process_) {
      const { label, file } = paths(process_.slot, process_.role);
      spawnSync('launchctl', ['bootout', `${domain}/${process_.label ?? label}`]);
      await fs.rm(file, { force: true });
    },
  };
};

export async function waitHealthy(port: number, manifest: ReleaseManifest, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last = 'not started';
  while (Date.now() < deadline) {
    const version = await fetchVersion(port, 2000);
    if (version) {
      if (version.commitSha === manifest.commitSha && version.releaseId === manifest.releaseId) {
        if (version.health === 'failing' || version.health === 'unreachable') {
          last = `health ${version.healthCode ?? version.health}`;
        } else {
          const today = await fetch(`http://127.0.0.1:${port}/api/today`, { signal: AbortSignal.timeout(4000), headers: { host: `127.0.0.1:${port}`, ...probeAuthHeaders() } }).catch(() => null);
          if (today?.ok) return version;
          last = `/api/today ${today?.status ?? 'unreachable'}`;
        }
      } else last = `identity ${version.releaseId}`;
    } else if (await legacyIdentity(port, manifest)) {
      // A pre-R1 build has no version route; its exact index.html bytes are the identity we can verify.
      return { releaseId: manifest.releaseId, commitSha: manifest.commitSha, version: manifest.version, schemaVersion: null, health: 'legacy' };
    }
    await delay(500);
  }
  throw new ReleaseError('slot_unhealthy', `新槽位 ${port} 未在时限内健康：${last}`);
}

async function legacyIdentity(port: number, manifest: ReleaseManifest) {
  const response = await fetch(`http://127.0.0.1:${port}/today`, { signal: AbortSignal.timeout(4000), headers: { host: `127.0.0.1:${port}`, ...probeAuthHeaders() } }).catch(() => null);
  return response?.ok && sha256(Buffer.from(await response.arrayBuffer())) === manifest.artifacts.indexHtmlSha256;
}

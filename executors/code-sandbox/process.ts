import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { CodeSandboxExecutorError } from './validate.ts';
import { capText } from './shared.ts';
import type { SpawnedOutcome, OutcomeKind } from './shared.ts';

// Portable POSIX rlimits for bounded child processes. `memoryMb` falls back from
// RLIMIT_AS (`ulimit -v`) to RLIMIT_DATA (`ulimit -d`) and is best-effort: macOS
// rejects both, so language harnesses keep their own in-process memory guard.
export type ProcessRlimits = { readonly cpuSec?: number; readonly memoryMb?: number; readonly nofile?: number; readonly fileBytes?: number };
export type BoundedProcessSpec = {
  readonly command: string; readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv; readonly cwd: string;
  readonly timeoutMs: number; readonly maxStdoutBytes: number; readonly maxStderrBytes?: number; readonly maxCombinedBytes?: number;
  readonly input?: string | Buffer; readonly signal?: AbortSignal; readonly rlimits?: ProcessRlimits; readonly meta?: { readonly maxBytes: number };
};
export type BoundedProcessOutcome = {
  readonly kind: OutcomeKind; readonly exitCode: number | null; readonly stdout: string;
  readonly stderr: string; readonly durationMs: number; readonly meta: string;
};
export type SpawnSpec = {
  readonly command: string; readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv; readonly cwd: string;
  readonly timeoutMs: number; readonly maxOutputBytes: number; readonly input?: string; readonly signal?: AbortSignal;
};
const MAX_META_BYTES = 1024;
const basePathParts = (): readonly string[] =>
  [...new Set(['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin', path.dirname(process.execPath)])];

let cachedPython: string | undefined;
export function pythonCommand(): string {
  if (cachedPython !== undefined) return cachedPython;
  const probe = spawnSync('python3', ['-I', '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', timeout: 3000, env: { PATH: basePathParts().join(':') } });
  const resolved = typeof probe.stdout === 'string' ? probe.stdout.trim() : '';
  if (probe.status === 0 && resolved.length > 0) return (cachedPython = resolved);
  throw new CodeSandboxExecutorError('python3 解释器不可用，无法执行 python 沙盒。');
}

export function cleanEnv(scratchDir: string, pythonBinDir?: string, passthrough: readonly string[] = []): NodeJS.ProcessEnv {
  const parts = pythonBinDir === undefined ? basePathParts() : [pythonBinDir, ...basePathParts()];
  const env: NodeJS.ProcessEnv = {
    PATH: [...new Set(parts)].join(':'), HOME: scratchDir, TMPDIR: scratchDir, TEMP: scratchDir, TMP: scratchDir,
    PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONSAFEPATH: '1', PYTHONUTF8: '1',
    NODE_OPTIONS: '', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
  };
  for (const key of passthrough) if (process.env[key] !== undefined) env[key] = process.env[key];
  return env;
}
export function dockerEnv(): NodeJS.ProcessEnv {
  return {
    PATH: basePathParts().join(':'), HOME: process.env.HOME ?? tmpdir(), LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
    ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
  };
}

function killProcessGroup(pid: number): void {
  for (const target of [-pid, pid]) try { process.kill(target, 'SIGKILL'); } catch { /* already exited */ }
}

function limitCommands(r: ProcessRlimits): readonly string[] {
  const commands: string[] = [], guard = ' 2>/dev/null || true';
  if (r.cpuSec !== undefined) commands.push(`ulimit -t ${Math.max(1, Math.ceil(r.cpuSec))}${guard}`);
  if (r.fileBytes !== undefined) commands.push(`ulimit -f ${Math.max(0, Math.ceil(r.fileBytes / 512))}${guard}`);
  if (r.nofile !== undefined) commands.push(`ulimit -n ${Math.max(1, Math.floor(r.nofile))}${guard}`);
  if (r.memoryMb !== undefined) {
    const kb = Math.max(1, Math.floor(r.memoryMb)) * 1024;
    commands.push(`ulimit -v ${kb} 2>/dev/null || ulimit -d ${kb} 2>/dev/null || true`);
  }
  return commands;
}

// Apply rlimits through a POSIX sh launcher that `exec`s the real command: argv stays
// a single executable plus positional parameters, so no shell parsing touches user data.
function launchSpec(spec: BoundedProcessSpec): { readonly command: string; readonly args: readonly string[] } {
  const limits = spec.rlimits === undefined ? [] : limitCommands(spec.rlimits);
  return limits.length
    ? { command: '/bin/sh', args: ['-c', `${limits.join('; ')}; exec "$@"`, 'mangekyo-bounded-process', spec.command, ...spec.args] }
    : { command: spec.command, args: spec.args };
}

export function runBoundedProcess(spec: BoundedProcessSpec): Promise<BoundedProcessOutcome> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const launcher = launchSpec(spec);
    const stderrLimit = spec.maxStderrBytes ?? spec.maxStdoutBytes;
    const child = spawn(launcher.command, [...launcher.args], {
      detached: true, cwd: spec.cwd, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env: spec.env,
    });
    const stdoutChunks: Buffer[] = [], stderrChunks: Buffer[] = [], metaChunks: Buffer[] = [];
    let stdoutBytes = 0, stderrBytes = 0, combinedBytes = 0, metaBytes = 0;
    let settled = false, pendingKind: OutcomeKind | undefined, closeFallback: NodeJS.Timeout | undefined;
    const stopWatchers = (): void => {
      clearTimeout(timer);
      spec.signal?.removeEventListener('abort', onAbort);
    };
    const finalize = (exitCode: number | null): void => {
      if (settled) return;
      settled = true; stopWatchers();
      clearTimeout(closeFallback);
      resolve({
        kind: pendingKind ?? 'exit', exitCode: pendingKind === undefined ? exitCode : null,
        stdout: capText(Buffer.concat(stdoutChunks).toString('utf8'), spec.maxStdoutBytes),
        stderr: capText(Buffer.concat(stderrChunks).toString('utf8'), stderrLimit),
        durationMs: Date.now() - started, meta: Buffer.concat(metaChunks).toString('utf8'),
      });
    };
    const force = (kind: OutcomeKind): void => {
      if (pendingKind !== undefined || settled) return;
      pendingKind = kind; if (typeof child.pid === 'number') killProcessGroup(child.pid);
      closeFallback = setTimeout(() => finalize(null), 500);
      closeFallback.unref();
    };
    const onAbort = (): void => force('aborted');
    const timer = setTimeout(() => force('timeout'), spec.timeoutMs);
    child.on('error', error => {
      if (settled) return;
      settled = true;
      stopWatchers();
      reject(new CodeSandboxExecutorError(`无法启动沙盒子进程：${error.message}`));
    });
    const onData = (chunks: Buffer[], limit: number) => (chunk: Buffer) => {
      if (pendingKind !== undefined) return;
      combinedBytes += chunk.length;
      if (chunks === stdoutChunks) stdoutBytes += chunk.length; else stderrBytes += chunk.length;
      chunks.push(chunk);
      if (stdoutBytes > spec.maxStdoutBytes || stderrBytes > limit || (spec.maxCombinedBytes !== undefined && combinedBytes > spec.maxCombinedBytes)) force('output_limit');
    };
    child.stdout.on('data', onData(stdoutChunks, spec.maxStdoutBytes));
    child.stderr.on('data', onData(stderrChunks, stderrLimit));
    const metaStream = child.stdio?.[3] as unknown as NodeJS.ReadableStream | null;
    metaStream?.on('data', (chunk: Buffer) => {
      if (spec.meta === undefined || pendingKind !== undefined) return;
      metaBytes += chunk.length;
      if (metaBytes > spec.meta.maxBytes) return force('output_limit');
      metaChunks.push(chunk);
    });
    child.on('close', code => finalize(code));
    if (spec.signal?.aborted) onAbort();
    else spec.signal?.addEventListener('abort', onAbort, { once: true });
    if (child.stdin) {
      child.stdin.on('error', () => undefined);
      child.stdin.end(spec.input ?? '');
    }
  });
}

export function runIsolatedProcess(spec: SpawnSpec): Promise<SpawnedOutcome> {
  const metaNonce = randomBytes(16).toString('hex');
  return runBoundedProcess({
    ...spec, maxStdoutBytes: spec.maxOutputBytes, maxStderrBytes: spec.maxOutputBytes,
    maxCombinedBytes: spec.maxOutputBytes, env: { ...spec.env, MGKYO_META_NONCE: metaNonce },
    meta: { maxBytes: MAX_META_BYTES },
  }).then(outcome => {
    let rssKb = 0;
    for (const match of outcome.meta.matchAll(new RegExp(`^MGKYO_RSS_${metaNonce}=(\\d+)$`, 'gm'))) rssKb = Number.parseInt(match[1] ?? '0', 10);
    return {
      kind: outcome.kind, exitCode: outcome.exitCode, stdout: outcome.stdout, stderr: outcome.stderr,
      durationMs: outcome.durationMs, rssKb,
    };
  });
}

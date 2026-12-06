import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { CodeSandboxExecutorError } from './validate.ts';
import { capText } from './shared.ts';
import type { SpawnedOutcome, OutcomeKind } from './shared.ts';

export type SpawnSpec = {
  readonly command: string; readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv;
  readonly cwd: string; readonly timeoutMs: number; readonly maxOutputBytes: number;
  readonly input?: string; readonly signal?: AbortSignal;
};
const MAX_META_BYTES = 1024;
const basePathParts = (): readonly string[] =>
  [...new Set(['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin', path.dirname(process.execPath)])];

let cachedPython: string | undefined;
export function pythonCommand(): string {
  if (cachedPython !== undefined) return cachedPython;
  const probe = spawnSync('python3', ['-I', '-c', 'import sys; print(sys.executable)'],
    { encoding: 'utf8', timeout: 3000, env: { PATH: basePathParts().join(':') } });
  const resolved = typeof probe.stdout === 'string' ? probe.stdout.trim() : '';
  if (probe.status === 0 && resolved.length > 0) return (cachedPython = resolved);
  throw new CodeSandboxExecutorError('python3 解释器不可用，无法执行 python 沙盒。');
}

export function cleanEnv(scratchDir: string, pythonBinDir?: string): NodeJS.ProcessEnv {
  const parts = pythonBinDir === undefined ? basePathParts() : [pythonBinDir, ...basePathParts()];
  return {
    PATH: [...new Set(parts)].join(':'), HOME: scratchDir, TMPDIR: scratchDir, TEMP: scratchDir, TMP: scratchDir,
    PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONSAFEPATH: '1', PYTHONUTF8: '1',
    NODE_OPTIONS: '', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
  };
}
export function dockerEnv(): NodeJS.ProcessEnv {
  return {
    PATH: basePathParts().join(':'), HOME: process.env.HOME ?? tmpdir(), LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
    ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
  };
}

function killProcessGroup(pid: number): void {
  for (const target of [-pid, pid]) {
    try { process.kill(target, 'SIGKILL'); } catch { /* already exited */ }
  }
}

export function runIsolatedProcess(spec: SpawnSpec): Promise<SpawnedOutcome> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const metaNonce = randomBytes(16).toString('hex');
    const child = spawn(spec.command, [...spec.args], {
      detached: true, cwd: spec.cwd, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      env: { ...spec.env, MGKYO_META_NONCE: metaNonce },
    });
    const stdoutChunks: Buffer[] = [], stderrChunks: Buffer[] = [], metaChunks: Buffer[] = [];
    let combinedBytes = 0, settled = false, pendingKind: OutcomeKind | undefined, closeFallback: NodeJS.Timeout | undefined;
    const stopWatchers = (): void => {
      clearTimeout(timer);
      spec.signal?.removeEventListener('abort', onAbort);
    };
    const finalize = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      stopWatchers();
      clearTimeout(closeFallback);
      let rssKb = 0;
      const metaText = Buffer.concat(metaChunks).toString('utf8');
      for (const match of metaText.matchAll(new RegExp(`^MGKYO_RSS_${metaNonce}=(\\d+)$`, 'gm'))) rssKb = Number.parseInt(match[1] ?? '0', 10);
      resolve({
        kind: pendingKind ?? 'exit', exitCode: pendingKind === undefined ? exitCode : null,
        stdout: capText(Buffer.concat(stdoutChunks).toString('utf8'), spec.maxOutputBytes),
        stderr: capText(Buffer.concat(stderrChunks).toString('utf8'), spec.maxOutputBytes),
        durationMs: Date.now() - started, rssKb,
      });
    };
    const force = (kind: OutcomeKind): void => {
      if (pendingKind !== undefined || settled) return;
      pendingKind = kind;
      if (typeof child.pid === 'number') killProcessGroup(child.pid);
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
    const onData = (chunks: Buffer[]) => (chunk: Buffer) => {
      if (pendingKind !== undefined) return;
      combinedBytes += chunk.length;
      chunks.push(chunk);
      if (combinedBytes > spec.maxOutputBytes) force('output_limit');
    };
    child.stdout.on('data', onData(stdoutChunks));
    child.stderr.on('data', onData(stderrChunks));
    const metaStream = child.stdio[3] as unknown as NodeJS.ReadableStream | null;
    let metaBytes = 0;
    metaStream?.on('data', (chunk: Buffer) => {
      if (pendingKind !== undefined) return;
      metaBytes += chunk.length;
      if (metaBytes > MAX_META_BYTES) return force('output_limit');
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

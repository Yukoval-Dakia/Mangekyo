import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { isRecord, type CodeSandboxRunReportWire } from '@mangekyo/kernel';
import type { NormalizedRequest } from './validate.ts';
import { CONTAINER_NAME_PATTERN, CodeSandboxExecutorError, intInRange, must, validImageRef } from './validate.ts';
import type { CaseResult, SpawnedOutcome } from './shared.ts';
import { assembleReport, capText, throwIfAborted, totalBudgetOf } from './shared.ts';
import { dockerEnv, runIsolatedProcess } from './process.ts';

const MAX_CONTAINER_OUTPUT_BYTES = 6 * 1024 * 1024;
const RUN_STATUSES = new Set(['passed', 'failed', 'timeout', 'runtime_error', 'syntax_error', 'output_limit_exceeded']);

export type DockerCommandOutcome =
  | { readonly kind: 'closed'; readonly code: number | null; readonly stdout: Buffer; readonly stderr: Buffer }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'overflow' }
  | { readonly kind: 'unavailable' };

export function buildContainerRunArgs(options: {
  readonly image: string;
  readonly containerName: string;
  readonly memoryMb: number;
  readonly pidsLimit?: number;
  readonly tmpfsSizeMb?: number;
  readonly workdir?: string;
  readonly command?: readonly string[];
}): readonly string[] {
  const image = validImageRef(options.image, '容器镜像');
  must(typeof options.containerName === 'string' && CONTAINER_NAME_PATTERN.test(options.containerName), '容器名称必须是合法的 Docker 标识符。');
  intInRange(options.memoryMb, 32, 512, '容器内存');
  const pids = options.pidsLimit === undefined ? 32 : intInRange(options.pidsLimit, 1, 256, '进程数限制');
  const tmpfsMb = options.tmpfsSizeMb === undefined ? 64 : intInRange(options.tmpfsSizeMb, 1, 256, '临时目录大小');
  if (options.workdir !== undefined) {
    must(typeof options.workdir === 'string' && /^\/[A-Za-z0-9_./-]{0,127}$/.test(options.workdir) && !options.workdir.includes('..'), '工作目录必须是合法路径。');
  }
  return [
    'run', '--rm', '-i', '--pull=never', '--name', options.containerName,
    '--network=none', '--read-only', '--cap-drop=ALL', `--pids-limit=${pids}`, '--ulimit', 'nofile=64:64',
    '--tmpfs', `/tmp:rw,noexec,nosuid,nodev,size=${tmpfsMb}m`, '--security-opt=no-new-privileges',
    `--memory=${options.memoryMb}m`, `--memory-swap=${options.memoryMb}m`, '--cpus=0.5', '--user=65534:65534',
    ...(options.workdir ? ['--workdir', options.workdir] : []),
    image,
    ...(options.command ?? []),
  ];
}

export function removeDockerContainer(containerName: string): Promise<void> {
  return new Promise(resolve => {
    const child = spawn('docker', ['rm', '-f', containerName], { stdio: 'ignore', env: dockerEnv() });
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 3_000);
    timer.unref();
    child.once('error', done);
    child.once('close', done);
  });
}

export function runDockerCommand(options: {
  readonly containerName: string;
  readonly image: string;
  readonly memoryMb: number;
  readonly input: string;
  readonly timeoutMs: number;
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes: number;
  readonly pidsLimit?: number;
  readonly tmpfsSizeMb?: number;
  readonly workdir?: string;
  readonly command?: readonly string[];
}): Promise<DockerCommandOutcome> {
  return new Promise(resolve => {
    let child;
    try {
      const args = buildContainerRunArgs(options);
      child = spawn('docker', [...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      resolve({ kind: 'unavailable' });
      return;
    }
    let settled = false;
    let timedOut = false;
    let overflow = false;
    let cleanup: Promise<void> | undefined;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const finish = (outcome: DockerCommandOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const clean = () => cleanup ??= removeDockerContainer(options.containerName);
    const stop = (outcome: DockerCommandOutcome) => {
      if (settled) return;
      child.kill('SIGKILL');
      void clean().then(() => finish(outcome));
    };
    const attach = (stream: NodeJS.ReadableStream, limit: number, chunks: Buffer[]) => {
      let bytes = 0;
      stream.on('data', (chunk: Buffer) => {
        if (timedOut || overflow) return;
        bytes += chunk.length;
        if (bytes > limit) {
          overflow = true;
          stop({ kind: 'overflow' });
          return;
        }
        chunks.push(chunk);
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop({ kind: 'timeout' });
    }, options.timeoutMs);
    attach(child.stdout, options.maxStdoutBytes, stdout);
    attach(child.stderr, options.maxStderrBytes, stderr);
    child.once('error', () => {
      if (!timedOut && !overflow) finish({ kind: 'unavailable' });
    });
    child.once('close', (code: number | null) => {
      const outcome: DockerCommandOutcome = timedOut ? { kind: 'timeout' }
        : overflow ? { kind: 'overflow' }
          : { kind: 'closed', code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
      if (!timedOut && !overflow && code === 0) finish(outcome);
      else void clean().then(() => finish(outcome));
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input);
  });
}

type ContainerRow = {
  readonly caseId: string; readonly status: string; readonly actualOutput?: string;
  readonly durationMs?: number; readonly stderr?: string; readonly exitCode?: number;
};
type ContainerReport = {
  readonly compileError?: string; readonly timedOut?: boolean; readonly peakMemoryMb?: number;
  readonly results: readonly ContainerRow[];
};

function parseContainerReport(stdout: string, input: NormalizedRequest): ContainerReport {
  const lines = stdout.split('\n').filter(line => line.trim().length > 0);
  if (!lines.length) throw new CodeSandboxExecutorError('容器未返回任何执行报告。');
  let parsed: unknown;
  try { parsed = JSON.parse(lines.at(-1) ?? ''); } catch { throw new CodeSandboxExecutorError('容器执行报告不是合法 JSON。'); }
  const bad = (detail: string) => new CodeSandboxExecutorError(`容器执行报告校验失败：${detail}。`);
  if (!isRecord(parsed)) throw bad('条目必须是纯对象');
  const report = parsed as unknown as ContainerReport;
  if (!Array.isArray(report.results)) throw new CodeSandboxExecutorError('容器执行报告缺少 results 数组。');
  if (report.compileError !== undefined && typeof report.compileError !== 'string') throw bad('compileError 必须是字符串');
  const knownIds = new Set(input.cases.map(tc => tc.caseId));
  const seenIds = new Set<string>();
  for (const row of report.results as unknown[]) {
    if (!isRecord(row)) throw bad('条目必须是纯对象');
    if (typeof row.caseId !== 'string' || !knownIds.has(row.caseId)) throw bad(`未知用例标识 ${String(row.caseId)}`);
    if (seenIds.has(row.caseId)) throw bad(`重复用例标识 ${row.caseId}`);
    seenIds.add(row.caseId);
    if (typeof row.status !== 'string' || !RUN_STATUSES.has(row.status)) throw bad(`非法用例状态 ${String(row.status)}`);
    if (row.actualOutput !== undefined && typeof row.actualOutput !== 'string') throw bad('actualOutput 必须是字符串');
    if (row.stderr !== undefined && typeof row.stderr !== 'string') throw bad('stderr 必须是字符串');
    if (row.durationMs !== undefined && (typeof row.durationMs !== 'number' || !Number.isFinite(row.durationMs) || row.durationMs < 0)) {
      throw bad('durationMs 必须是非负有限数');
    }
    if (row.exitCode !== undefined && !Number.isInteger(row.exitCode)) throw bad('退出码必须是整数');
  }
  return report;
}

function containerResultRow(row: ContainerRow, input: NormalizedRequest): CaseResult {
  const cap = input.limits.maxOutputBytes;
  return {
    caseId: row.caseId, status: row.status as CaseResult['status'],
    ...(row.actualOutput === undefined ? {} : { actualOutput: capText(row.actualOutput, cap) }),
    ...(row.durationMs === undefined ? {} : { durationMs: Math.max(0, row.durationMs) }),
    ...(row.stderr === undefined ? {} : { stderr: capText(row.stderr, cap) }),
    ...(Number.isInteger(row.exitCode) ? { exitCode: row.exitCode } : {}),
  };
}

export async function runInContainerMode(input: NormalizedRequest): Promise<CodeSandboxRunReportWire> {
  const startedAt = Date.now();
  const budget = totalBudgetOf(input);
  const containerName = `mangekyo-sandbox-${randomUUID()}`;
  const args = buildContainerRunArgs({ image: input.containerImage ?? '', containerName, memoryMb: input.limits.memoryMb });
  const payload = JSON.stringify({
    language: input.language, sourceCode: input.sourceCode, limits: input.limits, cases: input.cases, totalTimeoutMs: budget,
    ...(input.entrypoint === undefined ? {} : { entrypoint: input.entrypoint }),
  });
  let outcome: SpawnedOutcome;
  try {
    throwIfAborted(input.signal);
    outcome = await runIsolatedProcess({
      command: 'docker', args, env: dockerEnv(), cwd: tmpdir(),
      timeoutMs: budget, maxOutputBytes: MAX_CONTAINER_OUTPUT_BYTES, input: payload,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  } finally {
    await removeDockerContainer(containerName);
  }
  if (outcome.kind === 'aborted') throwIfAborted(input.signal);
  if (outcome.kind === 'output_limit') throw new CodeSandboxExecutorError('容器输出超出限值，执行报告不可信，已拒绝评分。');
  let report: ContainerReport;
  try {
    report = parseContainerReport(outcome.stdout, input);
  } catch (error) {
    if (outcome.kind === 'timeout' && error instanceof CodeSandboxExecutorError) return assembleReport({ input, startedAt, results: [], timedOut: true });
    throw error;
  }
  const peak = report.peakMemoryMb;
  const peakMemoryMb = typeof peak === 'number' && Number.isFinite(peak) && peak >= 0 && peak <= input.limits.memoryMb * 2 ? peak : undefined;
  const compileError = typeof report.compileError === 'string' && report.compileError.trim().length > 0
    ? { compileError: capText(report.compileError, input.limits.maxOutputBytes) } : {};
  return assembleReport({
    input, startedAt, results: report.results.map(row => containerResultRow(row, input)),
    timedOut: report.timedOut === true || outcome.kind === 'timeout',
    ...compileError, ...(peakMemoryMb === undefined ? {} : { peakMemoryMb }),
  });
}

import { chmod, lstat, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CodeSandboxRunReportWire } from '@mangekyo/kernel';
import { resolveCodeSandboxAdmission, validateRequest, type CodeSandboxMode, type CodeSandboxRunRequest, type NormalizedRequest } from './validate.ts';
import type { CaseResult, SpawnedOutcome } from './shared.ts';
import { assembleReport, capText, throwIfAborted, totalBudgetOf } from './shared.ts';
import { cleanEnv, pythonCommand, runIsolatedProcess } from './process.ts';
import { runInContainerMode } from './container.ts';
const PRECHECK_DIAGNOSTIC_BYTES = 8192;
const PYTHON_HARNESS = fileURLToPath(new URL('./python-harness.py', import.meta.url));
const NODE_HARNESS = fileURLToPath(new URL('./node-harness.mjs', import.meta.url));
let cachedPythonHarness: string | undefined;
async function pythonHarnessSource(): Promise<string> {
  if (cachedPythonHarness === undefined) cachedPythonHarness = await readFile(PYTHON_HARNESS, 'utf8');
  return cachedPythonHarness;
}

// Restore writability before cleanup without ever following student symlinks (A8-05): lstat the
// root first — a same-UID student can replace its case directory with a symlink before exiting,
// and chmod/readdir would otherwise retarget the victim tree. Recursion enters real directories only.
async function removeTree(dir: string): Promise<void> {
  const root = await lstat(dir).catch(() => null);
  if (root === null) return;
  if (!root.isDirectory()) {
    await rm(dir, { force: true }).catch(() => undefined);
    return;
  }
  await chmod(dir, 0o700).catch(() => undefined);
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const full = path.join(dir, name), stat = await lstat(full).catch(() => null);
    if (stat === null || stat.isSymbolicLink()) continue;
    await chmod(full, stat.isDirectory() ? 0o700 : 0o600).catch(() => undefined);
    if (stat.isDirectory()) await removeTree(full);
  }
  await rm(dir, { recursive: true, force: true });
}

// Every case (and the syntax precheck) stages its own private copy of the student
// source inside a per-case mkdtemp directory: writes, deletes, truncations or
// symlinks inside one case can never reach another, and harness files stay inside
// this package, outside every student-writable path.
async function withCaseRun<T>(
  tmpRoot: string, input: NormalizedRequest, run: (student: string, caseDir: string) => Promise<T>,
): Promise<T> {
  const caseDir = await mkdtemp(path.join(tmpRoot, 'mangekyo-case-'));
  try {
    const extension = input.language === 'python' ? 'py' : input.language === 'javascript' ? 'mjs' : 'mts';
    const student = path.join(caseDir, `student.${extension}`);
    await writeFile(student, input.sourceCode, { encoding: 'utf8', mode: 0o400 });
    return await run(student, caseDir);
  } finally {
    await removeTree(caseDir);
  }
}

async function spawnCase(
  student: string, scratchDir: string, input: NormalizedRequest, kind: 'check' | 'run',
  timeoutMs: number, maxOutputBytes: number, stdin?: string,
): Promise<SpawnedOutcome> {
  const submode = input.entrypoint === undefined ? 'script' : 'entry';
  const tail = input.entrypoint === undefined ? [] : [input.entrypoint];
  const cpuSec = String(Math.ceil(input.limits.timeoutMs / 1000) + 1);
  let command: string, args: string[], env: NodeJS.ProcessEnv;
  if (input.language === 'python') {
    const executable = pythonCommand();
    const rest = kind === 'check'
      ? ['check', student, cpuSec, String(input.limits.memoryMb)]
      : ['run', student, submode, cpuSec, String(input.limits.memoryMb), ...tail];
    command = executable;
    args = ['-I', '-c', await pythonHarnessSource(), ...rest];
    env = cleanEnv(scratchDir, path.dirname(executable));
  } else {
    const rest = kind === 'check' ? ['check', student] : ['run', student, submode, ...tail];
    const vmFlag = kind === 'check' ? ['--experimental-vm-modules'] : [];
    command = process.execPath;
    args = [
      '--no-warnings', ...vmFlag, `--max-old-space-size=${input.limits.memoryMb}`, '--disable-proto=throw',
      '--no-addons', '--permission', `--allow-fs-read=${student}`, NODE_HARNESS, ...rest,
    ];
    env = cleanEnv(scratchDir);
  }
  return runIsolatedProcess({
    command, args, env, cwd: scratchDir, timeoutMs, maxOutputBytes,
    ...(stdin === undefined ? {} : { input: stdin }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
}

function toCaseResult(caseId: string, outcome: SpawnedOutcome, input: NormalizedRequest): CaseResult {
  const durationMs = Math.max(0, Math.round(outcome.durationMs));
  const stderr = capText(outcome.stderr, input.limits.maxOutputBytes);
  const diagnostics = stderr.trim().length > 0 ? { stderr } : {};
  if (outcome.kind === 'timeout') return { caseId, status: 'timeout', durationMs, ...diagnostics };
  if (outcome.kind === 'output_limit') {
    return { caseId, status: 'output_limit_exceeded', durationMs, ...(outcome.stdout.length > 0 ? { actualOutput: outcome.stdout } : {}), ...diagnostics };
  }
  if (outcome.kind === 'exit' && outcome.exitCode === 0) {
    return { caseId, status: 'passed', actualOutput: outcome.stdout, durationMs, exitCode: 0, ...diagnostics };
  }
  return { caseId, status: 'runtime_error', durationMs, exitCode: outcome.exitCode ?? 1, ...diagnostics };
}

async function runInProcessMode(input: NormalizedRequest): Promise<CodeSandboxRunReportWire> {
  const startedAt = Date.now(), deadlineAt = startedAt + totalBudgetOf(input), tmpRoot = await realpath(tmpdir());
  const results: CaseResult[] = [];
  let timedOut = false, peakRssKb = 0, compileError: string | undefined;
  throwIfAborted(input.signal);
  const preBudget = Math.min(5000, Math.max(2000, input.limits.timeoutMs), Math.max(1, deadlineAt - Date.now()));
  const precheck = await withCaseRun(tmpRoot, input, (student, caseDir) =>
    spawnCase(student, caseDir, input, 'check', preBudget, Math.max(input.limits.maxOutputBytes, PRECHECK_DIAGNOSTIC_BYTES)));
  if (precheck.kind === 'aborted') throwIfAborted(input.signal);
  peakRssKb = Math.max(peakRssKb, precheck.rssKb);
  if (!(precheck.kind === 'exit' && precheck.exitCode === 0)) {
    if (precheck.kind === 'timeout' && (preBudget < 2000 || Date.now() >= deadlineAt)) timedOut = true;
    else {
      const detail = precheck.stderr.trim();
      compileError = capText(detail || (precheck.kind === 'timeout' ? '语法预检超时（疑似资源耗尽构造）。' : '语法预检失败。'), input.limits.maxOutputBytes);
      const exitCode = precheck.exitCode ?? 1;
      for (const tc of input.cases) results.push({ caseId: tc.caseId, status: 'syntax_error', durationMs: 0, stderr: compileError, exitCode });
    }
  } else {
    for (const tc of input.cases) {
      throwIfAborted(input.signal);
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        timedOut = true;
        break;
      }
      const budget = Math.min(input.limits.timeoutMs, remaining);
      const outcome = await withCaseRun(tmpRoot, input, (student, caseDir) =>
        spawnCase(student, caseDir, input, 'run', budget, input.limits.maxOutputBytes, tc.input));
      if (outcome.kind === 'aborted') throwIfAborted(input.signal);
      peakRssKb = Math.max(peakRssKb, outcome.rssKb);
      results.push(toCaseResult(tc.caseId, outcome, input));
      if (outcome.kind === 'timeout' && (budget < input.limits.timeoutMs || Date.now() >= deadlineAt)) timedOut = true;
    }
  }
  return assembleReport({ input, startedAt, results, timedOut, peakRssKb, ...(compileError === undefined ? {} : { compileError }) });
}

export async function runCodeSandbox(request: CodeSandboxRunRequest): Promise<CodeSandboxRunReportWire> {
  const input = validateRequest(request);
  throwIfAborted(input.signal);
  if (input.mode === 'container') return runInContainerMode(input);
  return runInProcessMode(input);
}

export type ResolvedCodeSandboxRunner = {
  readonly mode: CodeSandboxMode; readonly image?: string;
  readonly run: (request: CodeSandboxRunRequest) => Promise<unknown>;
};
// Single runner admission shared by the host server, workbook assessment, and
// teaching tools. `base` lets an injected runner keep its own transport while it
// gains the same image forcing and production rejection as the default runner.
export function resolveCodeSandboxRunner(
  env: NodeJS.ProcessEnv = process.env, base?: (request: CodeSandboxRunRequest) => Promise<unknown>,
): ResolvedCodeSandboxRunner | undefined {
  const admission = resolveCodeSandboxAdmission(env), defaultRun = base ?? runCodeSandbox;
  if (admission.image !== undefined) {
    const image = admission.image;
    return { mode: 'container', image, run: request => defaultRun({ ...request, mode: 'container', containerImage: image }) };
  }
  if (admission.production || (base === undefined && !admission.allowUnsafeProcess)) return undefined;
  return { mode: 'process', run: defaultRun };
}

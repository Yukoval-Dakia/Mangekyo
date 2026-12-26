import fs from 'node:fs/promises';
import os from 'node:os';
import { describe, expect, it, onTestFinished } from 'vitest';
import { CodeSandboxInputError, runCodeSandbox } from './index.ts';
import { buildContainerRunArgs } from './container.ts';
import type { CodeSandboxRunRequest } from './validate.ts';

const limits = { timeoutMs: 500, memoryMb: 128, maxOutputBytes: 256 } as const;
const base = {
  language: 'python', sourceCode: 'pass', limits,
  cases: [{ caseId: 'c1', input: 'hi' }], allowUnsafeProcessMode: true,
} as const;
type Language = CodeSandboxRunRequest['language'];
const run = (language: Language, sourceCode: string, entrypoint?: string) =>
  runCodeSandbox({ ...base, language, sourceCode, ...(entrypoint && { entrypoint }) });
const repeatPython = (sourceCode: string) => runCodeSandbox({
  ...base, sourceCode, cases: ['c1', 'c2'].map(caseId => ({ caseId, input: '' })),
});

describe('runCodeSandbox process mode', () => {
  it('isolates repeated Python cases from filesystem sabotage', async () => {
    const sabotage = `import os, sys
def attempt(fn):
    try: fn()
    except OSError: pass
attempt(lambda: os.unlink("student.py"))
attempt(lambda: os.chmod(os.getcwd(), 0o500))
attempt(lambda: os.symlink("/tmp/x-marker", "link"))
sys.stdout.write("link:" + str(os.path.islink("link")))`;
    const { results } = await repeatPython(sabotage);
    expect(results.map(r => [r.caseId, r.status])).toEqual([['c1', 'passed'], ['c2', 'passed']]);
  }, 20000);

  it.each([
    ['python', undefined, 'import sys; sys.stdout.write("argv0=" + sys.argv[0])', 'argv0=<student>'],
    ['javascript', undefined, 'import fs from "node:fs"\nconsole.log(fs.readFileSync(0, "utf8").trim().toUpperCase())',
      'HI\n'],
    ['javascript', 'solve', 'export function solve(text) { return text + "!" }', 'hi!'],
    ['typescript', 'solve', 'export function solve(text: string): string { return text.trim() }', 'hi'],
    ['javascript', 'solve', 'export function solve() { return Symbol("x") }', 'Symbol(x)'],
    ['python', undefined,
      'import os\ntry:\n    os.killpg(os.getpgrp(), 9)\nexcept PermissionError:\n    print("blocked")',
      'blocked\n'],
  ] as const)('runs %s %s %s → %s', async (language, entrypoint, source, actualOutput) => {
    const report = await run(language, source, entrypoint);
    expect(report.results).toMatchObject([{ status: 'passed', actualOutput }]);
  }, 20000);

  it.each([
    ['python', undefined, 'w = open("evil.txt", "w")\nw.write("payload")\nw.close()'],
    ['python', undefined, 'import os\nos.kill(os.getppid(), 9)'],
    ['javascript', 'solve', 'export function solve() { return "unused" }\nexport function then(r) { r("HIJACKED") }'],
    ['javascript', 'solve', 'process.exit(0)\nexport function solve(text) { return text }'],
    ['javascript', undefined, 'throw null'],
    ['javascript', undefined, 'import fs from "node:fs"\nfs.readFileSync("/etc/passwd", "utf8")'],
    ['javascript', undefined, 'import fs from "node:fs"\nfs.writeFileSync("evil.txt", "x")'],
    ['javascript', undefined, 'import cp from "node:child_process"\ncp.execSync("id")'],
    ['javascript', undefined, 'process.kill(process.ppid, "SIGKILL")'],
    ['javascript', 'solve', 'export function solve() { process.kill(process.ppid, "SIGKILL"); return "x" }'],
    ['javascript', undefined, 'import p from "node:process"\np._kill(process.ppid, 9)'],
  ] as const)('A8-01/02 traps %s %s %s', async (language, entrypoint, source) => {
    const report = await run(language, source, entrypoint);
    expect(report.results).toMatchObject([{ status: 'runtime_error' }]);
    expect(JSON.stringify(report)).not.toContain('unexpected');
  }, 20000);

  it('caps output on the result channel', async () => {
    const report = await run('javascript', 'import { writeSync } from "node:fs"\nwriteSync(3, "x".repeat(2048))');
    expect(report.results).toMatchObject([{ status: 'output_limit_exceeded' }]);
  });

  it('rejects unapproved process mode', async () => {
    const { allowUnsafeProcessMode: _drop, ...unsigned } = base;
    for (const mode of [undefined, 'process'] as const) await expect(
      runCodeSandbox({ ...unsigned, sourceCode: 'print(1)', ...(mode ? { mode } : {}) }),
    ).rejects.toBeInstanceOf(CodeSandboxInputError);
  }, 20000);

  it('cleanup never follows a symlinked case root into the victim tree (A8-05)', async () => {
    const victim = await fs.mkdtemp(os.tmpdir() + '/mgkyo-victim-');
    onTestFinished(() => fs.rm(victim, { recursive: true, force: true }));
    await fs.writeFile(victim + '/precious.txt', 'data', { mode: 0o644 });
    await fs.mkdir(victim + '/subdir', { mode: 0o755 });
    const escape = `import os
real = os.getcwd()
os.unlink(real + "/student.py")
os.chdir("/")
os.rmdir(real)
os.symlink(${JSON.stringify(victim)}, real)`;
    await repeatPython(escape);
    expect([(await fs.stat(victim + '/precious.txt')).mode & 0o777, (await fs.stat(victim + '/subdir')).mode & 0o777])
      .toEqual([0o644, 0o755]);
  }, 20000);

  it('rejects hostile input shapes and container cli injection', async () => {
    for (const shape of [
      { language: 'ruby' }, { language: 3 }, { sourceCode: 3 }, { limits: null }, { cases: null }, { cases: [] },
      { cases: Array(2) }, { cases: [{ caseId: 'c1', input: '', expectedOutput: 1 }] },
      { cases: [{ caseId: 'c1', input: '', hidden: 1 }] }, { cases: [{ caseId: 'bad\x00id', input: '' }] },
      { limits: { ...limits, maxOutputBytes: 128 } }, { entrypoint: 'constructor' }, { entrypoint: 'eval' },
      { entrypoint: 'bad-name' }, { entrypoint: '__proto__' }, { extraKey: 1 },
    ]) await expect(runCodeSandbox({ ...base, ...shape } as CodeSandboxRunRequest))
      .rejects.toBeInstanceOf(CodeSandboxInputError);
    const container = { image: 'python:3.13-alpine', containerName: 'probe', memoryMb: 64 };
    const args = buildContainerRunArgs(container);
    for (const flag of [
      '--rm', '-i', '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--pids-limit=32', '--memory=64m', '--memory-swap=64m', '--cpus=0.5', '--user=65534:65534', '--tmpfs',
    ]) expect(args).toContain(flag);
    expect(args.filter(a => /^(?:-v$|--mount$|--volume|-e$|--env)/.test(a))).toEqual([]);
    for (const inj of [
      { image: '--privileged' }, { image: 'evil image' }, { image: 'evil/../escape' }, { image: '-v' },
      { containerName: '--rm=x' }, { containerName: 'bad name' }, { memoryMb: 8 }, { memoryMb: 4096 },
    ]) expect(() => buildContainerRunArgs({ ...container, ...inj }), JSON.stringify(inj))
      .toThrow(CodeSandboxInputError);
  });
});

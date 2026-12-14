import { describe, expect, it } from 'vitest';
import { CodeSandboxInputError, runCodeSandbox } from './index.ts';
import { buildContainerRunArgs } from './container.ts';
import type { CodeSandboxRunRequest } from './validate.ts';

const limits = { timeoutMs: 500, memoryMb: 128, maxOutputBytes: 256 } as const;
const base = {
  language: 'python',
  sourceCode: 'pass',
  limits,
  cases: [{ caseId: 'c1', input: 'hi' }],
  allowUnsafeProcessMode: true,
} as const;
type Report = Awaited<ReturnType<typeof runCodeSandbox>>;
type RunInput = Partial<CodeSandboxRunRequest> & Pick<CodeSandboxRunRequest, 'language' | 'sourceCode'>;
const firstOf = (r: Report) => r.results[0] as NonNullable<Report['results'][number]>;
const run = ({ entrypoint, ...rest }: RunInput) =>
  runCodeSandbox({ ...base, ...rest, ...(entrypoint === undefined ? {} : { entrypoint }) });
const py = (sourceCode: string, entrypoint?: string) =>
  run(entrypoint === undefined ? { language: 'python', sourceCode } : { language: 'python', sourceCode, entrypoint });
const expectFirst = (p: Promise<Report>, expected: Record<string, unknown>) => p.then(r => expect(firstOf(r)).toMatchObject(expected));

describe('runCodeSandbox process mode', () => {
  it('hardens Python, JS, and TS sandboxes against filesystem, argv, thenable, and exit escapes', async () => {
    await expectFirst(py('w = open("evil.txt", "w")\nw.write("payload")\nw.close()'), { status: 'runtime_error' });
    const sabotage = `import os, sys
def attempt(fn):
    try: fn()
    except OSError: pass
attempt(lambda: os.unlink("student.py"))
attempt(lambda: os.chmod(os.getcwd(), 0o500))
attempt(lambda: os.symlink("/tmp/x-marker", "link"))
sys.stdout.write("link:" + str(os.path.islink("link")))`;
    expect(
      (
        await run({
          language: 'python',
          sourceCode: sabotage,
          cases: [
            { caseId: 'c1', input: '' },
            { caseId: 'c2', input: '' },
          ],
        })
      ).results.map(r => [r.caseId, r.status]),
    ).toEqual([
      ['c1', 'passed'],
      ['c2', 'passed'],
    ]);
    await expectFirst(py('import sys; sys.stdout.write("argv0=" + sys.argv[0])'), { status: 'passed', actualOutput: 'argv0=<student>' });
    await expectFirst(
      run({ language: 'javascript', sourceCode: 'import { writeSync } from "node:fs"\nwriteSync(3, "x".repeat(2048))' }),
      { status: 'output_limit_exceeded' },
    );

    await expectFirst(
      run({
        language: 'javascript',
        sourceCode: 'import fs from "node:fs"\nconsole.log(fs.readFileSync(0, "utf8").trim().toUpperCase())',
      }),
      { status: 'passed', actualOutput: 'HI\n' },
    );
    await expectFirst(
      run({ language: 'javascript', entrypoint: 'solve', sourceCode: 'export function solve(text) { return text + "!" }' }),
      { status: 'passed', actualOutput: 'hi!' },
    );
    await expectFirst(
      run({
        language: 'typescript',
        entrypoint: 'solve',
        sourceCode: 'export function solve(text: string): string { return text.trim() }',
      }),
      { status: 'passed', actualOutput: 'hi' },
    );
    await expectFirst(
      run({ language: 'javascript', entrypoint: 'solve', sourceCode: 'export function solve() { return Symbol("x") }' }),
      { status: 'passed', actualOutput: 'Symbol(x)' },
    );
    for (const [entrypoint, sourceCode] of [
      ['solve', 'export function solve() { return "unused" }\nexport function then(resolve) { resolve("HIJACKED") }'],
      ['solve', 'process.exit(0)\nexport function solve(text) { return text }'],
      [undefined, 'throw null'],
      [undefined, 'import fs from "node:fs"\nfs.readFileSync("/etc/passwd", "utf8")'],
      [undefined, 'import fs from "node:fs"\nfs.writeFileSync("evil.txt", "x")'],
      [undefined, 'import cp from "node:child_process"\ncp.execSync("id")'],
    ] as const)
      await expectFirst(run({ language: 'javascript', sourceCode, ...(entrypoint ? { entrypoint } : {}) }), {
        status: 'runtime_error',
      });
  }, 20000);

  it('blocks host-killing signals in process mode and rejects unapproved process mode (A8-01/02)', async () => {
    // process.kill must not reach the runtime host — blocked inside both script and entry harness paths.
    for (const [language, entrypoint, sourceCode] of [
      ['javascript', undefined, 'process.kill(process.ppid, "SIGKILL")'],
      ['javascript', 'solve', 'export function solve() { process.kill(process.ppid, "SIGKILL"); return "x" }'],
      ['javascript', undefined, 'import p from "node:process"\np._kill(process.ppid, 9)'],
    ] as const) {
      const report = await run({ language, sourceCode, ...(entrypoint ? { entrypoint } : {}) });
      expect(firstOf(report).status).toBe('runtime_error');
      expect(JSON.stringify(report)).not.toContain('unexpected');
    }
    // os.kill / os.killpg are blocked in the Python harness.
    await expectFirst(py('import os\nos.kill(os.getppid(), 9)'), { status: 'runtime_error' });
    await expectFirst(py('import os\ntry:\n    os.killpg(os.getpgrp(), 9)\nexcept PermissionError:\n    print("blocked")'), {
      status: 'passed',
      actualOutput: 'blocked\n',
    });
    // Process mode without an explicit opt-in is rejected at the validation boundary.
    const { allowUnsafeProcessMode: _drop, ...unsigned } = base;
    await expect(runCodeSandbox({ ...unsigned, sourceCode: 'print(1)' })).rejects.toBeInstanceOf(CodeSandboxInputError);
    await expect(runCodeSandbox({ ...unsigned, sourceCode: 'print(1)', mode: 'process' })).rejects.toBeInstanceOf(CodeSandboxInputError);
  }, 20000);

  it('cleanup never follows a symlinked case root into the victim tree (A8-05)', async () => {
    // The student unlinks its own files, removes the case dir, and symlinks a victim directory in
    // its place. Recursive chmod must not destroy permissions inside the victim tree.
    const fs = await import('node:fs/promises');
    const victim = await fs.mkdtemp((await import('node:os')).tmpdir() + '/mgkyo-victim-');
    await fs.writeFile(victim + '/precious.txt', 'data', { mode: 0o644 });
    await fs.mkdir(victim + '/subdir', { mode: 0o755 });
    const escape = `import os
real = os.getcwd()
os.unlink(real + "/student.py")
os.chdir("/")
os.rmdir(real)
os.symlink(${JSON.stringify(victim)}, real)`;
    await run({ language: 'python', sourceCode: escape, cases: [{ caseId: 'c1', input: '' }, { caseId: 'c2', input: '' }] });
    const mode = (await fs.stat(victim + '/precious.txt')).mode & 0o777;
    const dirMode = (await fs.stat(victim + '/subdir')).mode & 0o777;
    expect([mode, dirMode]).toEqual([0o644, 0o755]);
    await fs.rm(victim, { recursive: true, force: true });
  }, 20000);

  it('rejects hostile input shapes and container cli injection', async () => {
    for (const shape of [
      { language: 'ruby' }, { language: 3 }, { sourceCode: 3 }, { limits: null }, { cases: null }, { cases: [] }, { cases: Array(2) },
      { cases: [{ caseId: 'c1', input: '', expectedOutput: 1 }] }, { cases: [{ caseId: 'c1', input: '', hidden: 1 }] },
      { cases: [{ caseId: 'bad\x00id', input: '' }] }, { limits: { ...limits, maxOutputBytes: 128 } },
      { entrypoint: 'constructor' }, { entrypoint: 'eval' }, { entrypoint: 'bad-name' }, { entrypoint: '__proto__' }, { extraKey: 1 },
    ]) {
      const request = { ...base };
      Object.assign(request, shape);
      await expect(runCodeSandbox(request)).rejects.toBeInstanceOf(CodeSandboxInputError);
    }

    const args = buildContainerRunArgs({ image: 'python:3.13-alpine', containerName: 'probe', memoryMb: 64 });
    for (const flag of [
      '--rm',
      '-i',
      '--network=none',
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--pids-limit=32',
      '--memory=64m',
      '--memory-swap=64m',
      '--cpus=0.5',
      '--user=65534:65534',
      '--tmpfs',
    ])
      expect(args).toContain(flag);
    expect(args.some(a => a === '-v' || a === '--mount' || a.startsWith('--volume') || a === '-e' || a.startsWith('--env'))).toBe(false);
    for (const inj of [
      { image: '--privileged' },
      { image: 'evil image' },
      { image: 'evil/../escape' },
      { image: '-v' },
      { containerName: '--rm=x' },
      { containerName: 'bad name' },
      { memoryMb: 8 },
      { memoryMb: 4096 },
    ]) {
      expect(() => buildContainerRunArgs({ image: 'python:3.13-alpine', containerName: 'probe', memoryMb: 64, ...inj })).toThrow(
        CodeSandboxInputError,
      );
    }
  });
});

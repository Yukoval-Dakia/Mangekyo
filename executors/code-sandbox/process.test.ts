import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { cleanEnv, runBoundedProcess } from './index.ts';

const base = { cwd: tmpdir(), env: cleanEnv(tmpdir()), timeoutMs: 5_000, maxStdoutBytes: 1_024 } as const;
const node = (script: string) => ({ command: process.execPath, args: ['-e', script] });

describe('runBoundedProcess', () => {
  it('captures stdio, feeds stdin, and keeps the host environment out of the child', async () => {
    process.env.MANGEKYO_BOUNDED_LEAK = 'leaked';
    try {
      const script = 'process.stdin.on("data", d => process.stdout.write((process.env.MANGEKYO_BOUNDED_LEAK ?? "clean") + ":" + d))';
      expect(await runBoundedProcess({ ...base, ...node(script), input: 'in' }))
        .toMatchObject({ kind: 'exit', exitCode: 0, stdout: 'clean:in', stderr: '', meta: '' });
    } finally {
      delete process.env.MANGEKYO_BOUNDED_LEAK;
    }
  });

  it('caps each stream and the combined budget', async () => {
    const single = await runBoundedProcess({ ...base, ...node('process.stdout.write("x".repeat(4096))'), maxStdoutBytes: 512 });
    const combined = await runBoundedProcess({
      ...base, ...node('process.stdout.write("a".repeat(600));process.stderr.write("b".repeat(600))'),
      maxStdoutBytes: 2_048, maxStderrBytes: 2_048, maxCombinedBytes: 1_024,
    });
    expect([single.kind, Buffer.byteLength(single.stdout) <= 512, combined.kind])
      .toEqual(['output_limit', true, 'output_limit']);
  });

  it('kills the whole process group on timeout and abort', async () => {
    const marker = `mgkyo-bounded-${randomUUID()}`;
    const child = `require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>{},30000)","${marker}"],{stdio:"ignore"});setTimeout(()=>{},30000);`;
    expect((await runBoundedProcess({ ...base, timeoutMs: 200, ...node(child) })).kind).toBe('timeout');
    await new Promise(resolve => setTimeout(resolve, 100));
    const controller = new AbortController();
    const pending = runBoundedProcess({ ...base, timeoutMs: 10_000, ...node('setTimeout(() => {}, 10000)'), signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    expect([spawnSync('pgrep', ['-f', marker], { encoding: 'utf8' }).stdout.trim(), (await pending).kind])
      .toEqual(['', 'aborted']);
  });

  it('applies POSIX rlimits before exec', async () => {
    const py = 'import json,resource;print(json.dumps([resource.getrlimit(r)[0] for r in (resource.RLIMIT_CPU,resource.RLIMIT_NOFILE,resource.RLIMIT_FSIZE)]))';
    const outcome = await runBoundedProcess({
      ...base, command: 'python3', args: ['-I', '-c', py], rlimits: { cpuSec: 3, nofile: 64, fileBytes: 0 },
    });
    expect([outcome.kind, JSON.parse(outcome.stdout.trim())]).toEqual(['exit', [3, 64, 0]]);
  });
});

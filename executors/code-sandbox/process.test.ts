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
      const outcome = await runBoundedProcess({
        ...base,
        ...node('process.stdin.on("data", d => process.stdout.write((process.env.MANGEKYO_BOUNDED_LEAK ?? "clean") + ":" + d))'),
        input: 'in',
      });
      expect(outcome).toMatchObject({ kind: 'exit', exitCode: 0, stdout: 'clean:in', stderr: '', meta: '' });
    } finally {
      delete process.env.MANGEKYO_BOUNDED_LEAK;
    }
  });

  it('caps each stream and the combined budget', async () => {
    const single = await runBoundedProcess({ ...base, ...node('process.stdout.write("x".repeat(4096))'), maxStdoutBytes: 512 });
    expect(single.kind).toBe('output_limit');
    expect(Buffer.byteLength(single.stdout)).toBeLessThanOrEqual(512);
    const combined = await runBoundedProcess({
      ...base, ...node('process.stdout.write("a".repeat(600));process.stderr.write("b".repeat(600))'),
      maxStdoutBytes: 2_048, maxStderrBytes: 2_048, maxCombinedBytes: 1_024,
    });
    expect(combined.kind).toBe('output_limit');
  });

  it('kills the whole process group on timeout and abort', async () => {
    const marker = `mgkyo-bounded-${randomUUID()}`;
    const timedOut = await runBoundedProcess({
      ...base, timeoutMs: 200,
      ...node(`
        const { spawn } = require("node:child_process");
        spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "${marker}"], { stdio: "ignore" });
        setTimeout(() => {}, 30000);
      `),
    });
    expect(timedOut.kind).toBe('timeout');
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(spawnSync('pgrep', ['-f', marker], { encoding: 'utf8' }).stdout.trim()).toBe('');

    const controller = new AbortController();
    const pending = runBoundedProcess({ ...base, timeoutMs: 10_000, ...node('setTimeout(() => {}, 10000)'), signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    expect((await pending).kind).toBe('aborted');
  });

  it('applies POSIX rlimits before exec', async () => {
    const outcome = await runBoundedProcess({
      ...base, command: 'python3',
      args: ['-I', '-c', `import json, resource
limits = [resource.RLIMIT_CPU, resource.RLIMIT_NOFILE, resource.RLIMIT_FSIZE]
print(json.dumps([resource.getrlimit(limit)[0] for limit in limits]))`],
      rlimits: { cpuSec: 3, nofile: 64, fileBytes: 0 },
    });
    expect(outcome.kind).toBe('exit');
    expect(JSON.parse(outcome.stdout.trim())).toEqual([3, 64, 0]);
  });
});

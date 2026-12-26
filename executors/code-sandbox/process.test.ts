import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { cleanEnv, runBoundedProcess } from './index.ts';

const base = { cwd: tmpdir(), env: cleanEnv(tmpdir()), timeoutMs: 5_000, maxStdoutBytes: 1_024 } as const;
const node = (script: string, options: Partial<Parameters<typeof runBoundedProcess>[0]> = {}) =>
  runBoundedProcess({ ...base, command: process.execPath, args: ['-e', script], ...options });

describe('runBoundedProcess', () => {
  it('captures stdio, feeds stdin, and keeps the host environment out of the child', async () => {
    onTestFinished(() => { vi.unstubAllEnvs(); });
    vi.stubEnv('MANGEKYO_BOUNDED_LEAK', 'leaked');
    const script = `process.stdin.on("data", d => {
      process.stdout.write((process.env.MANGEKYO_BOUNDED_LEAK ?? "clean") + ":" + d)
    })`;
    const result = await node(script, { input: 'in', env: cleanEnv(tmpdir()) });
    expect(result).toMatchObject({ kind: 'exit', exitCode: 0, stdout: 'clean:in', stderr: '', meta: '' });
  });

  it.each(['stdout', 'stderr'] as const)('caps %s bytes', async stream => {
    const script = `process.${stream}.write("x".repeat(4096))`;
    const result = await node(script, stream === 'stdout' ? { maxStdoutBytes: 512 } : { maxStderrBytes: 512 });
    expect(result.kind).toBe('output_limit');
    expect(Buffer.byteLength(result[stream])).toBeLessThanOrEqual(512);
  });

  it.each([[512, 'exit'], [600, 'output_limit']] as const)('combined budget at %i per stream', async (size, kind) => {
    const script = `process.stdout.write("a".repeat(${size}))
      process.stderr.write("b".repeat(${size}))`;
    const result = await node(script, {
      maxStdoutBytes: 2048, maxStderrBytes: 2048, maxCombinedBytes: 1024,
    });
    expect(result.kind).toBe(kind);
    if (kind === 'exit') {
      expect(result).toMatchObject({ exitCode: 0, stdout: 'a'.repeat(size), stderr: 'b'.repeat(size) });
    }
  });

  it('kills the whole process group on timeout and abort', async () => {
    const marker = `mgkyo-bounded-${randomUUID()}`;
    const child = `require("node:child_process").spawn(process.execPath,
      ["-e", "setTimeout(()=>{},30000)", "${marker}"], {stdio:"ignore"});
      setTimeout(()=>{},30000);`;
    expect((await node(child, { timeoutMs: 200 })).kind).toBe('timeout');
    await new Promise(resolve => setTimeout(resolve, 100));
    const remaining = spawnSync('pgrep', ['-f', marker], { encoding: 'utf8' });
    expect([remaining.status, remaining.stdout.trim()]).toEqual([1, '']);
    const controller = new AbortController();
    const pending = node('setTimeout(() => {}, 10000)', { timeoutMs: 10_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    expect((await pending).kind).toBe('aborted');
  });

  it('applies POSIX rlimits before exec', async () => {
    const py = `import json, resource
limits = (resource.RLIMIT_CPU, resource.RLIMIT_NOFILE, resource.RLIMIT_FSIZE)
print(json.dumps([resource.getrlimit(r)[0] for r in limits]))`;
    const outcome = await runBoundedProcess({
      ...base, command: 'python3', args: ['-I', '-c', py], rlimits: { cpuSec: 3, nofile: 64, fileBytes: 0 },
    });
    expect([outcome.kind, JSON.parse(outcome.stdout.trim())]).toEqual(['exit', [3, 64, 0]]);
  });
});

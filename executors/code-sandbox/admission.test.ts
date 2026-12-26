import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { CodeSandboxRunReportWire } from '@mangekyo/kernel';
import {
  CodeSandboxInputError, resolveCodeSandboxImage, resolveCodeSandboxRunner, runCodeSandbox,
  type CodeSandboxRunRequest,
} from './index.ts';

const request: CodeSandboxRunRequest = {
  language: 'python', sourceCode: 'pass',
  limits: { timeoutMs: 100, memoryMb: 32, maxOutputBytes: 256 }, cases: [{ caseId: 'c1', input: '' }],
};
const report: CodeSandboxRunReportWire = {
  executorKind: 'isolated-code-sandbox', language: 'python', runId: 'probe',
  executedAtIso: new Date(0).toISOString(), totalDurationMs: 0, results: [],
};

describe('resolveCodeSandboxRunner', () => {
  const image = 'mangekyo-calculation:1';
  const production = { NODE_ENV: 'production' };
  const unsafe = { MANGEKYO_ALLOW_UNSAFE_PROCESS_SANDBOX: '1' };

  it.each([
    [{ MANGEKYO_CODE_SANDBOX_IMAGE: image }, { mode: 'container', image },
      { mode: 'container', containerImage: image }],
    [{}, { mode: 'process' }, request],
  ] as const)('runs with the resolved configuration %j', async (env, resolved, sent) => {
    const base = vi.fn(async () => report);
    const runner = resolveCodeSandboxRunner(env, base);
    expect(runner).toMatchObject(resolved);
    await runner!.run(request);
    expect(base.mock.calls).toMatchObject([[sent]]);
  });

  it('requires explicit process opt-in outside production and validates teaching images', () => {
    expect(resolveCodeSandboxRunner({})).toBeUndefined();
    expect(resolveCodeSandboxRunner(unsafe)).toMatchObject({ mode: 'process' });
    expect(resolveCodeSandboxImage({}, image)).toBe(image);
    const custom = 'python:3.12-slim';
    expect(resolveCodeSandboxImage({ MANGEKYO_CODE_SANDBOX_IMAGE: custom }, image)).toBe(custom);
    expect(() => resolveCodeSandboxRunner({ MANGEKYO_CODE_SANDBOX_IMAGE: '--privileged' }))
      .toThrow(CodeSandboxInputError);
  });

  it('rejects unsafe and injected process runners in production', async () => {
    expect(resolveCodeSandboxRunner(production, async () => report)).toBeUndefined();
    expect(resolveCodeSandboxRunner({ ...production, ...unsafe })).toBeUndefined();
    expect(resolveCodeSandboxImage(production, image)).toBeUndefined();
    onTestFinished(() => { vi.unstubAllEnvs(); });
    vi.stubEnv('NODE_ENV', 'production');
    await expect(runCodeSandbox({ ...request, allowUnsafeProcessMode: true }))
      .rejects.toBeInstanceOf(CodeSandboxInputError);
  });
});

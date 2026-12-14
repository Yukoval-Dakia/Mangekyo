import { describe, expect, it } from 'vitest';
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
  it('forces the configured image and fails closed in production without one', async () => {
    const calls: CodeSandboxRunRequest[] = [];
    const base = async (input: CodeSandboxRunRequest) => {
      calls.push(input);
      return report;
    };
    const resolved = resolveCodeSandboxRunner({ MANGEKYO_CODE_SANDBOX_IMAGE: 'mangekyo-calculation:1' }, base);
    expect(resolved).toMatchObject({ mode: 'container', image: 'mangekyo-calculation:1' });
    await resolved!.run(request);
    expect(calls[0]).toMatchObject({ mode: 'container', containerImage: 'mangekyo-calculation:1' });

    expect(resolveCodeSandboxRunner({ NODE_ENV: 'production' }, base)).toBeUndefined();
    expect(resolveCodeSandboxRunner({ NODE_ENV: 'production', MANGEKYO_ALLOW_UNSAFE_PROCESS_SANDBOX: '1' })).toBeUndefined();
    expect(resolveCodeSandboxRunner({})).toBeUndefined();
    expect(resolveCodeSandboxRunner({ MANGEKYO_ALLOW_UNSAFE_PROCESS_SANDBOX: '1' })).toMatchObject({ mode: 'process' });

    const injected = resolveCodeSandboxRunner({}, base);
    expect(injected?.mode).toBe('process');
    await injected!.run(request);
    expect(calls[1]).toBe(request);
    expect(() => resolveCodeSandboxRunner({ MANGEKYO_CODE_SANDBOX_IMAGE: '--privileged' })).toThrow(CodeSandboxInputError);
  });

  it('resolves images for teaching tools without enabling the host runner by default', () => {
    expect(resolveCodeSandboxImage({}, 'mangekyo-calculation:1')).toBe('mangekyo-calculation:1');
    expect(resolveCodeSandboxImage({ NODE_ENV: 'production' }, 'mangekyo-calculation:1')).toBeUndefined();
    expect(resolveCodeSandboxImage({ MANGEKYO_CODE_SANDBOX_IMAGE: 'python:3.12-slim' }, 'mangekyo-calculation:1')).toBe('python:3.12-slim');
  });

  it('rejects process mode in production even when the request opts in', async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await expect(runCodeSandbox({ ...request, allowUnsafeProcessMode: true })).rejects.toBeInstanceOf(CodeSandboxInputError);
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous;
    }
  });
});

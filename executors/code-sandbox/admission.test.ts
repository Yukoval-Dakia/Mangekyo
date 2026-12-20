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
  it('forces the configured image, resolves teaching images, and fails closed in production', async () => {
    const calls: CodeSandboxRunRequest[] = [];
    const base = async (input: CodeSandboxRunRequest) => (calls.push(input), report);
    const resolved = resolveCodeSandboxRunner({ MANGEKYO_CODE_SANDBOX_IMAGE: 'mangekyo-calculation:1' }, base);
    const injected = resolveCodeSandboxRunner({}, base);
    await resolved!.run(request);
    await injected!.run(request);
    expect([
      resolved, calls[0], resolveCodeSandboxRunner({ NODE_ENV: 'production' }, base),
      resolveCodeSandboxRunner({ NODE_ENV: 'production', MANGEKYO_ALLOW_UNSAFE_PROCESS_SANDBOX: '1' }),
      resolveCodeSandboxRunner({}), resolveCodeSandboxRunner({ MANGEKYO_ALLOW_UNSAFE_PROCESS_SANDBOX: '1' }),
      injected?.mode, calls[1],
      resolveCodeSandboxImage({}, 'mangekyo-calculation:1'),
      resolveCodeSandboxImage({ NODE_ENV: 'production' }, 'mangekyo-calculation:1'),
      resolveCodeSandboxImage({ MANGEKYO_CODE_SANDBOX_IMAGE: 'python:3.12-slim' }, 'mangekyo-calculation:1'),
    ]).toMatchObject([
      { mode: 'container', image: 'mangekyo-calculation:1' },
      { mode: 'container', containerImage: 'mangekyo-calculation:1' },
      undefined, undefined, undefined, { mode: 'process' }, 'process', request,
      'mangekyo-calculation:1', undefined, 'python:3.12-slim',
    ]);
    expect(() => resolveCodeSandboxRunner({ MANGEKYO_CODE_SANDBOX_IMAGE: '--privileged' }))
      .toThrow(CodeSandboxInputError);
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await expect(runCodeSandbox({ ...request, allowUnsafeProcessMode: true }))
        .rejects.toBeInstanceOf(CodeSandboxInputError);
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous;
    }
  });
});

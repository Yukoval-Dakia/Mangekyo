import { describe, expect, it } from 'vitest';
import { factId, type Json, type Revision } from '@mangekyo/kernel';
import { assessmentRelease, assessmentSubmission } from './views/assessment-values.ts';
import {
  diagnoseCodeSandbox, planCodeSandboxCriterion, readCodeSandboxBatch, scoreCodeSandbox, selectMinimalFailingCounterexample,
} from './views/code-sandbox-assessment.ts';

const ref = (suffix: number) => ({ id: factId(`01ARZ3NDEKTSV4RRFFQ69G5F${suffix}`), rev: 1 as Revision });
const releaseRef = ref(40);
const submissionRef = ref(41);
const source = { kind: 'product-rubric' as const, ref: ref(42), path: '/rubric' };
const limits = { timeoutMs: 2000, memoryMb: 128, maxOutputBytes: 4096 };
const publicCases = [
  { caseId: 'long', input: '12345678', expectedOutput: '8', weight: 1 },
  { caseId: 'tiny', input: '', expectedOutput: '0', weight: 1 },
];

function codeRelease(cases: readonly unknown[], parameters: Record<string, unknown> = {}) {
  return assessmentRelease({ releaseRef, items: [{
    itemId: 'code', promptRef: releaseRef, slots: [{ slotId: 'answer', schemaVersion: 'v1', fields: [{ path: '', kind: 'text' }] }],
    criteria: [{
      criterionId: 'c1', inputs: [{ slotId: 'answer', path: '' }], maximum: 2, source, missingEvidence: 'insufficient-evidence',
      evaluator: { id: 'code-test-suite', version: '1' },
      parameters: { language: 'javascript', limits, cases, qualitativeDimensions: ['code_quality'], ...parameters },
    }],
  }] });
}
function submission(release: ReturnType<typeof codeRelease>, value: unknown) {
  return assessmentSubmission({ releaseRef, submissionRef, answers: [{ itemId: 'code', slotId: 'answer', path: '', schemaVersion: 'v1', value }] }, release);
}
function codePlan(release: ReturnType<typeof codeRelease>, value: unknown) {
  const item = release.items[0]!;
  const plan = planCodeSandboxCriterion(item, item.criteria[0]!, submission(release, value), true);
  if ('state' in plan) throw new Error('Expected sandbox plan');
  return plan;
}
function evaluate(release: ReturnType<typeof codeRelease>, value: unknown, report: unknown) {
  const plan = codePlan(release, value);
  const outcome = scoreCodeSandbox(diagnoseCodeSandbox(plan, readCodeSandboxBatch(plan.batches[0]!, report)));
  return { outcome, sandbox: (outcome.state === 'scored' || outcome.state === 'partial' ? outcome.sandboxResult : null) as Record<string, Json> | null };
}
const baseReport = { executorKind: 'isolated-code-sandbox', language: 'javascript' };

describe('MAN-108 minimal failing counterexample selection', () => {
  it('orders by input bytes, then frame count, then original case order, skipping non-logical failures', () => {
    expect(selectMinimalFailingCounterexample([
      { caseId: 'long', input: '12345678', status: 'failed' },
      { caseId: 'tiny', input: '', status: 'failed' },
      { caseId: 'mid', input: '12', status: 'runtime_error' },
    ])).toEqual({ caseId: 'tiny', inputBytes: 0, frameCount: 0 });
    expect(selectMinimalFailingCounterexample([
      { caseId: 'many-frames', input: 'ab', status: 'failed', frameCount: 9 },
      { caseId: 'one-frame', input: 'cd', status: 'failed', frameCount: 1 },
    ])?.caseId).toBe('one-frame');
    expect(selectMinimalFailingCounterexample([
      { caseId: 'first', input: 'ab', status: 'failed', frameCount: 2 },
      { caseId: 'second', input: 'cd', status: 'failed', frameCount: 2 },
    ])?.caseId).toBe('first');
    // UTF-8 字节数而非 UTF-16 码元数：'汉'=3 字节 > 'ab'=2 字节。
    expect(selectMinimalFailingCounterexample([
      { caseId: 'han', input: '汉', status: 'failed' }, { caseId: 'ascii', input: 'ab', status: 'failed' },
    ])?.caseId).toBe('ascii');
    expect(selectMinimalFailingCounterexample([
      { caseId: 'ok', input: '', status: 'passed' },
      { caseId: 'hidden', input: '', status: 'failed', hidden: true },
      { caseId: 'slow', input: '', status: 'timeout' },
      { caseId: 'broken', input: '', status: 'syntax_error' },
      { caseId: 'absent', input: '', status: 'missing', passed: false },
      { caseId: 'real', input: 'xy', status: 'runtime_error' },
    ])?.caseId).toBe('real');
    expect(selectMinimalFailingCounterexample([{ caseId: 'ok', input: '', status: 'passed' }])).toBeNull();
  });

  it('picks the shortest public failing case and parses its true breakpoint line', async () => {
    const release = codeRelease(publicCases);
    const { outcome, sandbox } = await evaluate(release, { kind: 'text', value: 'console.log("x")' }, {
      ...baseReport,
      results: [
        { caseId: 'long', status: 'failed', actualOutput: 'x', durationMs: 3 },
        { caseId: 'tiny', status: 'runtime_error', stderr: 'Traceback\n  File "<student>", line 3, in <module>\nTypeError: boom' },
      ],
    });
    expect(outcome).toMatchObject({ state: 'scored', earned: 0 });
    expect(sandbox).toMatchObject({ verdict: 'failed', minimalFailingCaseId: 'tiny', breakpointLine: 3 });
    expect(sandbox?.abstainReason).toBeUndefined();
    expect(sandbox?.qualitativeDimensions).toEqual([expect.objectContaining({ state: 'unknown', countsTowardMastery: false })]);
  });
});

describe('MAN-108 epistemic abstention for interrupted or unfinished runs', () => {
  it('returns verdict unknown with breakpointLine instead of a zero score on syntax interruption', async () => {
    const release = codeRelease(publicCases, { language: 'python' });
    const diagnostic = '{"detail":"invalid syntax at line 2","lineno":2,"offset":4}';
    const { outcome, sandbox } = await evaluate(release, { kind: 'text', value: 'def solve(:\n  pass' }, {
      ...baseReport, language: 'python', compileError: diagnostic,
      results: publicCases.map(c => ({ caseId: c.caseId, status: 'syntax_error', stderr: diagnostic, durationMs: 0 })),
    });
    expect(outcome.state).toBe('partial');
    expect(outcome).not.toMatchObject({ state: 'scored', earned: 0 });
    expect(sandbox).toMatchObject({ verdict: 'unknown', breakpointLine: 2 });
    expect(sandbox?.abstainReason).toContain('语法');
    expect(sandbox?.abstainReason).toContain('不判 0 分');
    expect(outcome.state === 'partial' && outcome.reason).toBe(sandbox?.abstainReason);
    expect(sandbox?.minimalFailingCaseId).toBeUndefined();
  });

  it('abstains on timeout instead of inventing a logical error', async () => {
    const release = codeRelease(publicCases, { language: 'python' });
    const { outcome, sandbox } = await evaluate(release, { kind: 'text', value: 'while True: pass' }, {
      ...baseReport, language: 'python', timedOut: true,
      results: [{ caseId: 'long', status: 'timeout', durationMs: 2000 }],
    });
    expect(outcome.state).toBe('partial');
    expect(sandbox).toMatchObject({ verdict: 'unknown' });
    expect(sandbox?.abstainReason).toContain('超时');
    expect(sandbox?.abstainReason).toContain('不扣掌握度');
  });

  it('abstains with the marker line for half-written pseudocode that never passed a case', async () => {
    const release = codeRelease(publicCases, { language: 'python' });
    const { outcome, sandbox } = await evaluate(release, { kind: 'text', value: 'def solve():\n  pass\n' }, {
      ...baseReport, language: 'python',
      results: publicCases.map(c => ({ caseId: c.caseId, status: 'failed', actualOutput: '' })),
    });
    expect(outcome.state).toBe('partial');
    expect(sandbox).toMatchObject({ verdict: 'unknown', breakpointLine: 2 });
    expect(sandbox?.abstainReason).toContain('未写完');
  });
});

describe('MAN-108 traceFrames backward compatibility', () => {
  it('keeps MANGEKYO_TRACE_FRAMES_V1 frames for failing public cases and marks the minimal one', async () => {
    const release = assessmentRelease({ releaseRef, items: [{
      itemId: 'code', promptRef: releaseRef, slots: [{ slotId: 'answer', schemaVersion: 'v1', fields: [{ path: '', kind: 'structured' }] }],
      criteria: [{
        criterionId: 'c1', inputs: [{ slotId: 'answer', path: '' }], maximum: 2, source, missingEvidence: 'insufficient-evidence',
        evaluator: { id: 'code-test-suite', version: '1' },
        parameters: {
          language: 'python', limits, templateCode: 'n = int(input())\ntotal = ①\nprint(total)',
          cases: [
            { caseId: 'long', input: '12345678', expectedOutput: '8', weight: 1 },
            { caseId: 'tiny', input: '', expectedOutput: '0', weight: 1 },
            { caseId: 'secret', input: '9', expectedOutput: '9', weight: 1, hidden: true },
          ],
        },
      }],
    }] });
    const reportFor = (input: { cases: readonly { caseId: string }[] }) => ({
      executorKind: 'isolated-code-sandbox', language: 'python',
      results: input.cases.map(c => ({
        caseId: c.caseId, status: 'failed', actualOutput: 'x',
        stderr: `boom\nMANGEKYO_TRACE_FRAMES_V1=[{"line":2,"event":"line","variables":{"n":1}},{"line":3,"event":"return","variables":{"n":1,"total":0}}]`,
      })),
    });
    const answer = { kind: 'structured', value: { slotAnswers: { '①': '0' } } };
    const plan = codePlan(release, answer);
    const [visible, hidden] = plan.batches;
    expect(plan.batches.map(batch => batch.template)).toEqual(['public', 'hidden']);
    const first = readCodeSandboxBatch(visible!, reportFor(visible!.input));
    const combined = readCodeSandboxBatch(hidden!, reportFor(hidden!.input), first);
    const outcome = scoreCodeSandbox(diagnoseCodeSandbox(plan, combined));
    const sandbox = (outcome.state === 'scored' || outcome.state === 'partial' ? outcome.sandboxResult : null) as Record<string, Json> | null;
    expect(outcome).toMatchObject({ state: 'scored', earned: 0 });
    expect(sandbox).toMatchObject({ verdict: 'failed', minimalFailingCaseId: 'tiny', breakpointLine: 3 });
    const frames = sandbox?.traceFrames as { caseId: string; line: number; event: string; variables: unknown }[];
    expect(frames).toHaveLength(4);
    expect(frames.map(f => f.caseId)).toEqual(['long', 'long', 'tiny', 'tiny']);
    expect(frames.every(f => f.caseId !== 'secret')).toBe(true);
    expect(frames[0]).toEqual({ caseId: 'long', line: 2, event: 'line', variables: { n: 1 } });
  });

  it('MAN-143 collects controlled sys.settrace frames for free-form Python only on the minimal public failing case', async () => {
    const cases = [
      { caseId: 'long', input: '12345678', expectedOutput: '8', weight: 1 },
      { caseId: 'tiny', input: '5', expectedOutput: '5', weight: 1 },
      { caseId: 'secret', input: '9', expectedOutput: '9', weight: 1, hidden: true },
    ];
    const release = codeRelease(cases, { language: 'python' });
    const seenCalls: { caseIds: string[]; hasTraceHarness: boolean }[] = [];
    const reportFor = (input: { sourceCode: string; cases: readonly { caseId: string; input: string }[] }) => {
      const hasTraceHarness = input.sourceCode.includes('sys.settrace');
      seenCalls.push({ caseIds: input.cases.map(c => c.caseId), hasTraceHarness });
      if (hasTraceHarness) {
        return {
          executorKind: 'isolated-code-sandbox', language: 'python',
          results: input.cases.map(c => ({
            caseId: c.caseId, status: 'failed', actualOutput: '6',
            stderr: '\nMANGEKYO_TRACE_FRAMES_V1=[{"line":1,"event":"line","variables":{"n":5}},{"line":2,"event":"line","variables":{"n":5,"ans":6}}]',
          })),
        };
      }
      return {
        executorKind: 'isolated-code-sandbox', language: 'python',
        results: input.cases.map(c => ({ caseId: c.caseId, status: 'failed', actualOutput: 'wrong' })),
      };
    };
    const plan = codePlan(release, { kind: 'text', value: 'n = int(input())\nans = n + 1\nprint(ans)' });
    const first = plan.batches[0]!;
    const diagnosis = diagnoseCodeSandbox(plan, readCodeSandboxBatch(first, reportFor(first.input)));
    const outcome = scoreCodeSandbox(diagnosis, reportFor(diagnosis.traceInput!));
    const sandbox = (outcome.state === 'scored' || outcome.state === 'partial' ? outcome.sandboxResult : null) as Record<string, Json> | null;
    expect(seenCalls).toHaveLength(2);
    expect(seenCalls[0]).toEqual({ caseIds: ['long', 'tiny', 'secret'], hasTraceHarness: false });
    expect(seenCalls[1]).toEqual({ caseIds: ['tiny'], hasTraceHarness: true });
    expect(sandbox).toMatchObject({ verdict: 'failed', minimalFailingCaseId: 'tiny', breakpointLine: 2 });
    expect(sandbox?.traceFrames).toEqual([
      { caseId: 'tiny', line: 1, event: 'line', variables: { n: 5 } },
      { caseId: 'tiny', line: 2, event: 'line', variables: { n: 5, ans: 6 } },
    ]);
  });

  it('MAN-143 suppresses minimalFailingCaseId when unfinished code abstains as unknown', async () => {
    const release = codeRelease(publicCases, { language: 'python' });
    const { sandbox } = await evaluate(release, { kind: 'text', value: 'def solve():\n  pass\n' }, {
      ...baseReport, language: 'python',
      results: publicCases.map(c => ({ caseId: c.caseId, status: 'failed', actualOutput: '' })),
    });
    expect(sandbox?.verdict).toBe('unknown');
    expect(sandbox?.minimalFailingCaseId).toBeUndefined();
  });
});

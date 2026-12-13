import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CodeSandboxCard, detectCodeQuestion, normalizeCodeSandboxResult } from './CodeSandboxCard.tsx';
import { buildAttemptTiming, buildSubmissionBody, type SittingDraft } from './sitting-draft.ts';
import type { FocusedQuestion, WorkbookV2Detail } from './types.ts';
import { WorkbookSubmitConfirm } from './WorkbookChrome.tsx';

describe('workbook-v2 MAN-54 activations', () => {
  it('collects per-question effectiveDurationMs and pacing for all paper questions to activate ExamTimeValueBar', () => {
    const paper: WorkbookV2Detail = {
      id: 'paper-1',
      revision: 2,
      title: '配速测试卷',
      questions: [
        { id: 'q1', kind: 'numeric', prompt: '1+1', unit: null },
        { id: 'q2', kind: 'numeric', prompt: '2+2', unit: null },
      ],
    };
    const active: SittingDraft = {
      requestId: 'req-pacing-1234',
      revision: 2,
      items: { q1: { answer: '2', confidence: null }, q2: { answer: '4', confidence: null } },
      focusIds: [],
      flaggedIds: [],
      currentId: 'q2',
      frozen: false,
      timing: { q1: { ms: 2400, skipped: true, returned: true }, q2: { ms: 1600 } },
    };
    const timing = buildAttemptTiming(paper, active);
    expect(timing).toEqual({
      effectiveDurationMs: 4000,
      pacing: {
        version: 1,
        items: [
          { questionId: 'q1', effectiveDurationMs: 2400, skipped: true, returned: true },
          { questionId: 'q2', effectiveDurationMs: 1600, skipped: false, returned: false },
        ],
      },
    });
    const body = buildSubmissionBody(paper, paper.questions, active, {}, null, []);
    expect(body).toMatchObject({ paperRev: 2, effectiveDurationMs: 4000, pacing: timing.pacing });
  });

  it('strips hidden-case traceFrames and renders public sample button + M3E Python trace stepper', () => {
    const question: FocusedQuestion = {
      id: 'q1',
      kind: 'bank',
      prompt: '求和',
      codeSandbox: { slotId: 'code', path: '', templateCode: 'n = int(input())\ntotal = ①\nprint(total)', slotIds: ['①'] },
    };
    const spec = detectCodeQuestion(question)!;
    expect(spec.template?.slotIds).toEqual(['①']);

    const normalized = normalizeCodeSandboxResult({
      executorKind: 'isolated-code-sandbox',
      state: 'scored',
      passedCount: 2,
      totalCount: 2,
      caseOutcomes: [
        { caseId: 'pub-1', hidden: false, weight: 1, passed: true, status: 'passed' },
        { caseId: 'hid-1', hidden: true, weight: 1, passed: true, status: 'passed', stderr: 'secret' },
      ],
      traceFrames: [
        { caseId: 'pub-1', line: 2, event: 'line', variables: { n: 3, total: 0 } },
        { caseId: 'pub-1', line: 3, event: 'return', variables: { n: 3, total: 6 } },
        { caseId: 'hid-1', line: 2, event: 'line', variables: { secret: 99 } },
      ],
    });
    expect(normalized?.traceFrames).toHaveLength(2);
    expect(normalized?.traceFrames.some(f => f.caseId === 'hid-1')).toBe(false);

    const beforeSubmit = renderToStaticMarkup(createElement(CodeSandboxCard, {
      spec,
      rawAnswer: '[{"slotId":"code","path":"","value":{"kind":"structured","value":{"slotAnswers":{"①":"0"}}}}]',
      onRawAnswerChange: () => {},
      submitted: false,
      onRunPublicSample: async () => ({ available: true, publicCaseCount: 1 }),
    }));
    expect(beforeSubmit).toContain('试跑样例');
    expect(beforeSubmit).toContain('1 处填空');
    expect(beforeSubmit).toContain('aria-label="填空 ①"');

    const afterSubmit = renderToStaticMarkup(createElement(CodeSandboxCard, {
      spec,
      rawAnswer: '',
      submittedRawAnswer: '[{"slotId":"code","path":"","value":{"kind":"structured","value":{"slotAnswers":{"①":"0"}}}}]',
      onRawAnswerChange: () => {},
      submitted: true,
      sandboxResult: {
        executorKind: 'isolated-code-sandbox',
        state: 'scored',
        passedCount: 1,
        totalCount: 1,
        caseOutcomes: [{ caseId: 'pub-1', hidden: false, weight: 1, passed: true, status: 'passed' }],
        traceFrames: [
          { caseId: 'pub-1', line: 2, event: 'line', variables: { n: 3, total: 0 } },
          { caseId: 'pub-1', line: 3, event: 'return', variables: { n: 3, total: 6 } },
        ],
      },
    }));
    expect(afterSubmit).toContain('逐行变量轨迹');
    expect(afterSubmit).toContain('逐行变量步进滑块');
    expect(afterSubmit).toContain('第 1 / 2 步');
    expect(afterSubmit).toContain('total');
  });

  it('renders spoiler-free preSubmitPitfalls without blocking submission', () => {
    const html = renderToStaticMarkup(createElement(WorkbookSubmitConfirm, {
      answeredCount: 2,
      total: 2,
      loading: false,
      unavailable: false,
      pitfalls: [{ text: '逐步回查，有漏算或抄错吗？', anchors: [{ itemId: 'q1', number: 1 }] }],
      modelGradingIdsCount: 0,
      modelGradingTotal: 0,
      submissionBlocked: false,
      onJumpToItem: () => {},
      onSubmit: () => {},
      onBackToBlank: () => {},
    }));
    expect(html).toContain('卷前防踩坑自检');
    expect(html).toContain('逐步回查，有漏算或抄错吗？');
    expect(html).toContain('第 1 题');
    expect(html).toContain('交卷');
  });
});

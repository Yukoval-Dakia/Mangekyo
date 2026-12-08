// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import { OPEN_DESK_LENS_EVENT } from '../shell/desk-lens-events.ts';
import {
  buildBreakpointCompanionPayload, CodeSandboxCard, detectCodeQuestion, normalizeCodeSandboxResult, selectMinimalFailingCaseId,
} from './CodeSandboxCard.tsx';

const spec = detectCodeQuestion({ id: 'q1', kind: 'bank', prompt: '求和', codeSandbox: true, codeLanguage: 'python' })!;
const sourceCode = 'n = int(input())\ntotal = n + 1\nprint(total)';
const frames = [
  { caseId: 'tiny', line: 1, event: 'line', variables: { n: 0 } },
  { caseId: 'tiny', line: 2, event: 'line', variables: { n: 0, total: 1 } },
  { caseId: 'long', line: 1, event: 'line', variables: { n: 12345678 } },
];
const failingResult = {
  executorKind: 'isolated-code-sandbox', state: 'scored', verdict: 'failed',
  passedCount: 1, totalCount: 3, earned: 0, maximum: 2,
  minimalFailingCaseId: 'tiny', breakpointLine: 2,
  caseOutcomes: [
    { caseId: 'long', hidden: false, weight: 1, passed: false, status: 'failed' },
    { caseId: 'tiny', hidden: false, weight: 1, passed: false, status: 'runtime_error' },
    { caseId: 'ok', hidden: false, weight: 1, passed: true, status: 'passed' },
  ],
  qualitativeDimensions: [
    { dimension: '命名', reason: '同侪观察：total 可以更贴近题意。' },
    { dimension: '结构', reason: '同侪观察：可以拆出一个小函数。' },
    { dimension: '多余维度', reason: '不应出现。' },
  ],
  traceFrames: frames,
};
function card(sandboxResult: unknown) {
  return createElement(CodeSandboxCard, {
    spec, rawAnswer: sourceCode, submittedRawAnswer: sourceCode, onRawAnswerChange: () => {}, submitted: true, sandboxResult,
  });
}
const button = (container: Element, label: string) =>
  Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes(label));

describe('MAN-108 minimal failing counterexample live replay', () => {
  it('steps frames with line highlight and true locals, and jumps to the exception line', async () => {
    const view = await mountComponent(card(failingResult));
    try {
      const stepper = view.container.querySelector('[aria-label="最小失败反例单步现场"]')!;
      expect(stepper.textContent).toContain('反例 tiny');
      expect(stepper.querySelectorAll('.wbv2-trace-code li')).toHaveLength(3);
      expect(stepper.querySelector('li.is-active')?.textContent).toContain('n = int(input())');
      expect(stepper.querySelector('.wbv2-trace-vars')?.textContent).toContain('0');
      // 长输入反例不进入最小反例回放。
      expect(stepper.textContent).not.toContain('12345678');

      await clickElement(button(stepper, '下一步')!);
      expect(stepper.querySelector('li.is-active')?.textContent).toContain('total = n + 1');
      expect(stepper.querySelector('.wbv2-trace-vars')?.textContent).toContain('total');
      expect(stepper.textContent).toContain('第 2 / 2 步');

      await clickElement(button(stepper, '上一步')!);
      expect(stepper.querySelector('li.is-active')?.textContent).toContain('n = int(input())');
      await clickElement(button(stepper, '跳到异常行')!);
      expect(stepper.querySelector('li.is-active')?.textContent).toContain('total = n + 1');
      expect(stepper.textContent).toContain('断点 第 2 行');

      // 已通过的客观断言是平静短句，无总分折算、无红字 0 分。
      expect(view.container.textContent).toContain('客观断言成立 · 通过');
      expect(view.container.textContent).toContain('不折算总分');
      expect(view.container.textContent).not.toContain('得分 0');
    } finally {
      await view.unmount();
    }
  });

  it('keeps style advice in an explicit unknown lane with at most two peer observations and no fix code', () => {
    const normalized = normalizeCodeSandboxResult(failingResult)!;
    expect(normalized.verdict).toBe('failed');
    expect(selectMinimalFailingCaseId(normalized)).toBe('tiny');
    expect(normalized.qualitativeDimensions).toHaveLength(3);
    const payload = buildBreakpointCompanionPayload({ sourceCode, line: 2, caseId: 'tiny', variables: { n: 0, total: 1 } });
    expect(payload.prompt).toContain('第 2 行');
    expect(payload.prompt).toContain('total = 1');
    expect(payload.prompt).toContain('绝不给出完整可复制修复代码');
    expect(payload.prompt).not.toContain('print(total)');
  });

  it('abstains gently on unfinished code and dispatches openDeskLens with the breakpoint snapshot', async () => {
    const unknownResult = {
      executorKind: 'isolated-code-sandbox', state: 'partial', verdict: 'unknown',
      passedCount: 0, totalCount: 2, breakpointLine: 2,
      abstainReason: '代码在语法/缩进处中断，无法完成完整追踪：保持 unknown，不判 0 分、不扣掌握度。',
      compileError: '{"detail":"invalid syntax at line 2","lineno":2}',
      caseOutcomes: [{ caseId: 'tiny', hidden: false, weight: 1, passed: false, status: 'syntax_error' }],
      traceFrames: [],
    };
    const events: { slot: string; prompt?: string | undefined }[] = [];
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<{ slot: string; backtrace?: { prompt?: string } }>).detail;
      events.push({ slot: detail.slot, prompt: detail.backtrace?.prompt });
    };
    window.addEventListener(OPEN_DESK_LENS_EVENT, listener);
    const view = await mountComponent(card(unknownResult));
    try {
      expect(view.container.textContent).toContain('保持 unknown，不判 0 分、不扣掌握度');
      expect(view.container.textContent).toContain('断点在第 2 行');
      expect(view.container.textContent).not.toContain('得分 0');
      await clickElement(button(view.container, '带着这一行问同伴')!);
      expect(events).toHaveLength(1);
      expect(events[0]!.slot).toBe('companion');
      expect(events[0]!.prompt).toContain('第 2 行');
      expect(events[0]!.prompt).toContain('total = n + 1');
      expect(events[0]!.prompt).toContain('绝不给出完整可复制修复代码');
    } finally {
      await view.unmount();
      window.removeEventListener(OPEN_DESK_LENS_EVENT, listener);
    }
  });
});

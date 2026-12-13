// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import { CompanionLensSlot } from '../shell/DeskLens.tsx';
import { clearPendingCompanionBacktrace, OPEN_DESK_LENS_EVENT } from '../shell/desk-lens-events.ts';
import {
  buildBreakpointCompanionPayload, CodeSandboxCard, detectCodeQuestion, normalizeCodeSandboxResult, selectMinimalFailingCaseId,
} from './CodeSandboxCard.tsx';
import { WorkbookBottomDock, WorkbookHeader, WorkbookSubmitConfirm } from './WorkbookChrome.tsx';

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
      const stepper = view.container.querySelector('[aria-label="逐步查看未通过的样例"]')!;
      expect(stepper.textContent).toContain('样例 tiny');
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
      expect(view.container.textContent).toContain('测试通过');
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
      expect(view.container.textContent).toContain('暂时无法判断，不判 0 分、不扣掌握度');
      expect(view.container.textContent).toContain('断点在第 2 行');
      expect(view.container.textContent).toContain('invalid syntax at line 2');
      expect(view.container.textContent).not.toMatch(/"lineno"|保持 unknown/);
      expect(view.container.textContent).not.toContain('得分 0');
      expect(view.container.textContent).not.toContain('逐步查看未通过的样例');
      expect(view.container.textContent).not.toContain('Python python');
      expect(selectMinimalFailingCaseId(normalizeCodeSandboxResult(unknownResult)!)).toBeNull();
      await clickElement(button(view.container, '带着这一行问同伴')!);
      expect(events).toHaveLength(1);
      expect(events[0]!.slot).toBe('companion');
      expect(events[0]!.prompt).toContain('第 2 行');
      expect(events[0]!.prompt).toContain('total = n + 1');
      expect(events[0]!.prompt).toContain('绝不给出完整可复制修复代码');
      // 懒挂载 CompanionLensSlot 时消费 pendingCompanionBacktrace，同伴引用卡非空白。
      const lens = await mountComponent(createElement(CompanionLensSlot, {
        open: true, route: '/papers/01ARZ3NDEKTSV4RRFFQ69G5FAV', pageLabel: '试卷',
        settings: undefined, chats: { data: [], error: false, reload: () => {} },
        onOpenCompanion: () => {}, onOpenSettings: () => {},
      }));
      try {
        const chip = lens.container.querySelector('.companion-quote-chip')?.textContent ?? '';
        expect(chip).toContain('带着这一行问同伴');
        expect(chip).toContain('第 2 行');
        expect(chip).toContain('total = n + 1');
      } finally {
        await lens.unmount();
      }
    } finally {
      await view.unmount();
      clearPendingCompanionBacktrace();
      window.removeEventListener(OPEN_DESK_LENS_EVENT, listener);
    }
  });

  it('MAN-143 suppresses numeric scores for unknown/code-sandbox papers and prevents duplicate submit buttons', () => {
    const basePaper = {
      id: 'p1', title: 'Python 代码练习',
      questions: [{ id: 'q1', kind: 'bank' as const, prompt: '求和', codeSandbox: true, codeLanguage: 'python' }],
    };
    const headerProps = {
      paperId: 'p1', paper: basePaper, sitting: null, currentId: 'q1', answeredCount: 1, total: 1,
      singleQuestionOnly: false, busy: false, preSubmitOpen: false, busyAction: false, watermarkReady: true,
      retryIds: [], reviewHeadingRef: { current: null },
      onSelectAttempt: () => {}, onContinueDraft: () => {}, onRequestDiscard: () => {},
      onStartRedo: () => {}, onRefreshPaper: () => {}, onJumpToQuestion: () => {},
    };
    const sandboxBase = {
      criterionId: 'c1', executorKind: 'isolated-code-sandbox' as const, language: 'python' as const,
      verifiedIsolatedExecutor: true, timedOut: false, proportion: 0, earned: 0, maximum: 4, failedCount: 0,
      caseOutcomes: [], missingCaseIds: [], qualitativeDimensions: [],
    };
    const unknownHeader = renderToStaticMarkup(createElement(WorkbookHeader, {
      ...headerProps,
      submittedAttempt: {
        id: 'a1', requestId: 'r1', submittedAt: '2026-12-09T00:00:00.000Z',
        formalAssessment: { state: 'partial', score: { earned: 0, maximum: 4 } },
        assessments: [{ id: 'as1', questionId: 'q1', verdict: 'partial', feedback: '', evidence: [], sandboxResult: {
          ...sandboxBase, state: 'partial', verdict: 'unknown', passedCount: 0, totalCount: 4,
        } }],
      },
    }));
    expect(unknownHeader).toContain('暂时无法评分');
    expect(unknownHeader).not.toContain('0 / 4 分');

    const passedSandboxHeader = renderToStaticMarkup(createElement(WorkbookHeader, {
      ...headerProps,
      submittedAttempt: {
        id: 'a2', requestId: 'r2', submittedAt: '2026-12-09T00:00:00.000Z',
        formalAssessment: { state: 'scored', score: { earned: 3, maximum: 4 } },
        assessments: [{ id: 'as2', questionId: 'q1', verdict: 'partial', feedback: '', evidence: [], sandboxResult: {
          ...sandboxBase, state: 'scored', verdict: 'failed', passedCount: 3, totalCount: 4, proportion: 0.75, earned: 3,
        } }],
      },
    }));
    expect(passedSandboxHeader).toContain('测试已完成（不折算总分）');
    expect(passedSandboxHeader).not.toContain('3 / 4 分');

    const confirmHtml = renderToStaticMarkup(createElement(WorkbookSubmitConfirm, {
      answeredCount: 1, total: 1, loading: false, unavailable: false, pitfalls: [],
      modelGradingIdsCount: 0, modelGradingTotal: 0, submissionBlocked: false,
      onJumpToItem: () => {}, onSubmit: () => {}, onBackToBlank: () => {},
    }));
    expect(confirmHtml).toContain('确认交卷');
    const dockDuringConfirm = renderToStaticMarkup(createElement(WorkbookBottomDock, {
      questions: basePaper.questions, currentId: 'q1', index: 0, total: 1,
      lock: { locked: false, uploading: 0, failed: 0, blockedItemIds: [] },
      queuedOffline: false, error: '', frozen: false, busy: false, watermarkNotice: null,
      flagged: false, submissionBlocked: false, preSubmitOpen: true,
      onGo: () => {}, onToggleFlag: () => {}, onBeginSubmit: () => {},
    }));
    expect(dockDuringConfirm).not.toContain('>交卷<');
  });
});

// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clickElement, flushMicrotasks, mountComponent, pressKey, scoped, setInputValue,
} from '../__tests__/dom-harness.ts';
import {
  AUTH_REQUIRED_EVENT, AUTH_RESTORED_EVENT, type OnboardingInterviewDraft, type OnboardingInterviewResponse,
  type OnboardingRunResult,
} from '../api.ts';
import { latestKey } from '../deletion-watermark.ts';
import { dismissUndoToast, UndoToastHost } from '../ui/UndoToast.tsx';
import { OnboardingSurface } from './OnboardingSurface.tsx';

const state = vi.hoisted(() => ({
  interview: vi.fn(),
  runJob: vi.fn(),
  cancelJob: vi.fn(),
  undo: vi.fn(),
}));

vi.mock('../api', async importOriginal => {
  const actual = await importOriginal<typeof import('../api.ts')>();
  return {
    ...actual,
    runOnboardingInterviewStream: state.interview,
    runDurableJob: state.runJob,
    cancelDurableJob: state.cancelJob,
    undoOnboarding: state.undo,
  };
});

const draftV1: OnboardingInterviewDraft = {
  profileSummary: '高二物理和数学，每天 60 分钟，周六休息。',
  goalText: '一个月内夯实电磁感应与导数基础',
  campaign: 'sprint',
  dailyMinutes: 60,
  subjects: ['物理', '数学'],
  exams: [{ title: '期中考试', date: '2026-05-20', subjects: ['物理'] }],
  restWeekdays: [6],
  honestyNote: '确认后才会写入学习空间。',
};

const setupResult: OnboardingRunResult = {
  applied: { goalId: 'g1', disciplineCount: 2, conceptCount: 6, questionCount: 3 },
  undoToken: 'undo-ob-1',
  expiresAtMs: Date.now() + 10_000,
  honestyNote: '建档完成。',
  links: { today: '/today', graph: '/materials?tab=graph', bank: '/materials?tab=bank' },
};

describe('OnboardingSurface conversational Agent flow', () => {
  afterEach(() => {
    state.interview.mockReset();
    state.runJob.mockReset();
    state.cancelJob.mockReset();
    state.undo.mockReset();
    dismissUndoToast();
  });

  it('runs chip follow-up -> draft preview -> confirm durable job -> undo without form controls', async () => {
    state.interview
      .mockResolvedValueOnce({
        ready: false,
        reply: '想先主攻哪两门学科？',
        suggestions: ['物理和数学', '英语阅读'],
      })
      .mockResolvedValueOnce({
        ready: true,
        reply: '整理好了起步方案，看看是否合适。',
        suggestions: ['改成每天 45 分钟'],
        draft: draftV1,
      });
    state.runJob.mockResolvedValueOnce(setupResult);
    state.undo.mockResolvedValueOnce({ ok: true, status: 'undone', revertedCount: 8 });
    const onApplied = vi.fn();
    await using view = scoped(await mountComponent(
      <OnboardingSurface hasModel={true} onApplied={onApplied} />,
    ));
    expect(view.container.querySelectorAll('fieldset').length).toBe(0);
    expect(view.container.querySelectorAll('input[type="date"]').length).toBe(0);
    expect(view.container.querySelector('.tv2-icebreaker')).toBeNull();

    const firstChip = view.container.querySelector<HTMLButtonElement>('.ob-chips button');
    expect(firstChip).not.toBeNull();
    await clickElement(firstChip!);
    await flushMicrotasks();
    expect(state.interview).toHaveBeenCalledTimes(1);

    const followChip = Array.from(view.container.querySelectorAll<HTMLButtonElement>('.ob-chips button'))
      .find(b => b.textContent === '物理和数学');
    expect(followChip).toBeDefined();
    await clickElement(followChip!);
    await flushMicrotasks();

    expect(view.container.querySelector('.ob-draft-card')?.textContent).toContain('物理');
    expect(view.container.querySelector('.ob-draft-card')?.textContent).toContain('60');

    const confirmBtn = Array.from(view.container.querySelectorAll<HTMLButtonElement>('button'))
      .find(b => b.textContent?.includes('确认并开始建档'));
    expect(confirmBtn).toBeDefined();
    await clickElement(confirmBtn!);
    await flushMicrotasks();

    expect(state.runJob).toHaveBeenCalledTimes(1);
    expect(state.runJob.mock.calls[0]?.[0]).toBe('onboarding');
    expect(state.runJob.mock.calls[0]?.[2]).toMatchObject({
      profileText: draftV1.profileSummary,
      mode: 'llm',
      quickPrefs: {
        subjects: ['物理', '数学'],
        exams: draftV1.exams,
        restWeekdays: [6],
        dailyMinutes: 60,
        campaign: 'sprint',
      },
    });
    expect(onApplied).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector('.ob-success-card')?.textContent).toContain('2 门学科');

    const undoBtn = Array.from(view.container.querySelectorAll<HTMLButtonElement>('button'))
      .find(b => b.textContent?.includes('撤回'));
    expect(undoBtn).toBeDefined();
    await clickElement(undoBtn!);
    await flushMicrotasks();
    expect(state.undo).toHaveBeenCalledWith('undo-ob-1');
  });

  it('passes currentDraft on incremental chat revision and guides settings when hasModel is false', async () => {
    const revised: OnboardingInterviewDraft = { ...draftV1, subjects: ['物理'], dailyMinutes: 45 };
    state.interview
      .mockResolvedValueOnce({ ready: true, reply: '初版方案', suggestions: [], draft: draftV1 })
      .mockResolvedValueOnce({ ready: true, reply: '已改成只保留物理', suggestions: [], draft: revised });
    await using view = scoped(await mountComponent(<OnboardingSurface hasModel={true} />));
    const input = view.container.querySelector<HTMLTextAreaElement>('.ob-composer textarea')!;
    await setInputValue(input, '高二物理和数学');
    await pressKey(input, 'Enter');
    await flushMicrotasks();
    await setInputValue(input, '去掉数学，每天 45 分钟');
    await pressKey(input, 'Enter');
    await flushMicrotasks();
    expect(state.interview.mock.calls[1]?.[0]).toMatchObject({ currentDraft: draftV1 });
    expect(view.container.querySelector('.ob-draft-card')?.textContent).toContain('45');

    const onOpenSettings = vi.fn();
    await view.rerender(<OnboardingSurface hasModel={false} onOpenSettings={onOpenSettings} />);
    const settingsBtn = Array.from(view.container.querySelectorAll<HTMLButtonElement>('button'))
      .find(b => b.textContent?.includes('去设置连接模型'));
    expect(settingsBtn).toBeDefined();
    await clickElement(settingsBtn!);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector<HTMLTextAreaElement>('.ob-composer textarea')?.disabled).toBe(true);

    // Fallback link points to /me?section=models when onOpenSettings is absent (C4).
    await view.rerender(<OnboardingSurface hasModel={false} />);
    expect(view.container.querySelector('a[href="/me?section=models"]')).not.toBeNull();
  });

  it('aborts in-flight requests and clears drafts on deletion watermark and AUTH_REQUIRED_EVENT', async () => {
    const signals: AbortSignal[] = [];
    let resolvePending!: (value: OnboardingInterviewResponse) => void;
    state.interview
      .mockResolvedValueOnce({ ready: true, reply: '方案已整理', suggestions: [], draft: draftV1 })
      .mockImplementationOnce((_req, opts) => {
        if (opts?.signal) signals.push(opts.signal);
        return new Promise<OnboardingInterviewResponse>(resolve => { resolvePending = resolve; });
      });
    await using view = scoped(await mountComponent(<OnboardingSurface hasModel={true} />));
    const input = view.container.querySelector<HTMLTextAreaElement>('.ob-composer textarea')!;
    await setInputValue(input, '物理和数学');
    await pressKey(input, 'Enter');
    await flushMicrotasks();
    expect(view.container.querySelector('.ob-draft-card')).not.toBeNull();

    // Trigger deletion watermark: draft and turns must be wiped immediately.
    await act(async () => {
      window.dispatchEvent(new Event(latestKey));
    });
    await flushMicrotasks();
    expect(view.container.querySelector('.ob-draft-card')).toBeNull();
    expect(view.container.querySelectorAll('.ob-bubble--user').length).toBe(0);

    // Start an in-flight interview, then trigger AUTH_REQUIRED_EVENT.
    await setInputValue(input, '继续学物理');
    await pressKey(input, 'Enter');
    await flushMicrotasks();
    expect(signals[0]?.aborted).toBe(false);
    await act(async () => {
      window.dispatchEvent(new CustomEvent(AUTH_REQUIRED_EVENT));
    });
    await flushMicrotasks();
    expect(signals[0]?.aborted).toBe(true);
    expect(view.container.querySelectorAll('.ob-bubble--user').length).toBe(0);

    // Late resolution from aborted request must not write back stale turns/draft.
    await act(async () => {
      resolvePending({ ready: true, reply: '迟到回复', suggestions: [], draft: draftV1 });
    });
    await flushMicrotasks();
    expect(view.container.querySelector('.ob-draft-card')).toBeNull();
    expect(view.container.textContent).not.toContain('迟到回复');

    // AUTH_RESTORED_EVENT also resets conversation state cleanly.
    state.interview.mockResolvedValueOnce({ ready: true, reply: '恢复后新方案', suggestions: [], draft: draftV1 });
    await setInputValue(input, '重新规划');
    await pressKey(input, 'Enter');
    await flushMicrotasks();
    expect(view.container.querySelector('.ob-draft-card')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new CustomEvent(AUTH_RESTORED_EVENT));
    });
    await flushMicrotasks();
    expect(view.container.querySelector('.ob-draft-card')).toBeNull();
  });

  it('preserves a new request when stopping and resending immediately (requestSeq guard)', async () => {
    let settleFirst!: (value: OnboardingInterviewResponse) => void;
    let settleSecond!: (value: OnboardingInterviewResponse) => void;
    let secondDelta: ((d: string) => void) | undefined;
    state.interview
      .mockImplementationOnce(() => new Promise<OnboardingInterviewResponse>(resolve => { settleFirst = resolve; }))
      .mockImplementationOnce((_req, opts) => {
        secondDelta = opts?.onDelta;
        return new Promise<OnboardingInterviewResponse>(resolve => { settleSecond = resolve; });
      });
    await using view = scoped(await mountComponent(<OnboardingSurface hasModel={true} />));
    const input = view.container.querySelector<HTMLTextAreaElement>('.ob-composer textarea')!;
    await setInputValue(input, '第一句');
    await pressKey(input, 'Enter');
    await flushMicrotasks();

    const stopBtn = Array.from(view.container.querySelectorAll<HTMLButtonElement>('button'))
      .find(b => b.textContent?.includes('停止生成'))!;
    await clickElement(stopBtn);
    await flushMicrotasks();

    await setInputValue(input, '第二句');
    await pressKey(input, 'Enter');
    await flushMicrotasks();
    await act(async () => {
      secondDelta?.('第二轮流式预览');
    });
    await flushMicrotasks();

    // First request settles late; must NOT clear second request's interviewing or streaming preview.
    await act(async () => {
      settleFirst({ ready: false, reply: '过期回复', suggestions: [] });
    });
    await flushMicrotasks();
    expect(view.container.querySelector('.ob-stream-preview')?.textContent).toContain('第二轮流式预览');

    await act(async () => {
      settleSecond({ ready: false, reply: '第二轮完成', suggestions: [] });
    });
    await flushMicrotasks();
    expect(view.container.textContent).toContain('第二轮完成');
    expect(view.container.textContent).not.toContain('过期回复');
  });

  it('aborts only client commit stream on unmount and allows global UndoToast undo after leaving', async () => {
    let commitSignal: AbortSignal | undefined;
    state.interview.mockResolvedValueOnce({ ready: true, reply: '初版方案', suggestions: [], draft: draftV1 });
    state.runJob.mockImplementationOnce((_k, _id, _p, opts) => {
      commitSignal = opts?.signal;
      return new Promise(() => {});
    });
    const firstView = await mountComponent(<OnboardingSurface hasModel={true} />);
    const input = firstView.container.querySelector<HTMLTextAreaElement>('.ob-composer textarea')!;
    await setInputValue(input, '学物理');
    await pressKey(input, 'Enter');
    await flushMicrotasks();
    const confirm1 = Array.from(firstView.container.querySelectorAll<HTMLButtonElement>('button'))
      .find(b => b.textContent?.includes('确认并开始建档'))!;
    await clickElement(confirm1);
    await flushMicrotasks();
    expect(commitSignal?.aborted).toBe(false);
    await firstView.unmount();
    expect(commitSignal?.aborted).toBe(true);
    expect(state.cancelJob).not.toHaveBeenCalled();

    // Global undo toast remains operable even after unmounting OnboardingSurface.
    state.interview.mockResolvedValueOnce({ ready: true, reply: '初版方案', suggestions: [], draft: draftV1 });
    state.runJob.mockResolvedValueOnce({ ...setupResult, expiresAtMs: Date.now() + 10_000 });
    state.undo.mockResolvedValueOnce({ ok: true, status: 'undone', revertedCount: 8 });
    const onApplied = vi.fn();
    await using toastView = scoped(await mountComponent(<UndoToastHost />));
    const pageView = await mountComponent(<OnboardingSurface hasModel={true} onApplied={onApplied} />);
    const input2 = pageView.container.querySelector<HTMLTextAreaElement>('.ob-composer textarea')!;
    await setInputValue(input2, '学物理');
    await pressKey(input2, 'Enter');
    await flushMicrotasks();
    const confirm2 = Array.from(pageView.container.querySelectorAll<HTMLButtonElement>('button'))
      .find(b => b.textContent?.includes('确认并开始建档'))!;
    await clickElement(confirm2);
    await flushMicrotasks();
    await pageView.unmount();
    await flushMicrotasks();

    const toastUndoBtn = toastView.container.querySelector<HTMLButtonElement>('.m3-toast-undo');
    expect(toastUndoBtn).not.toBeNull();
    await clickElement(toastUndoBtn!);
    await flushMicrotasks();
    expect(state.undo).toHaveBeenCalledWith('undo-ob-1');
    expect(onApplied).toHaveBeenCalledTimes(2);
  });
});

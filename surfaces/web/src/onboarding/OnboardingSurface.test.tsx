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
  interview: vi.fn(), runJob: vi.fn(), cancelJob: vi.fn(), undo: vi.fn(),
}));

vi.mock('../api', async importOriginal => ({
  ...(await importOriginal<typeof import('../api.ts')>()),
  runOnboardingInterviewStream: state.interview,
  runDurableJob: state.runJob,
  cancelDurableJob: state.cancelJob,
  undoOnboarding: state.undo,
}));

const draftV1: OnboardingInterviewDraft = {
  profileSummary: '高二物理和数学，每天 60 分钟，周六休息。',
  goalText: '一个月内夯实电磁感应与导数基础',
  campaign: 'sprint', dailyMinutes: 60, subjects: ['物理', '数学'],
  exams: [{ title: '期中考试', date: '2026-05-20', subjects: ['物理'] }],
  restWeekdays: [6], honestyNote: '确认后才会写入学习空间。',
};

const setupResult: OnboardingRunResult = {
  applied: { goalId: 'g1', disciplineCount: 2, conceptCount: 6, questionCount: 3 },
  undoToken: 'undo-ob-1', expiresAtMs: Date.now() + 10_000, honestyNote: '建档完成。',
  links: { today: '/today', graph: '/materials?tab=graph', bank: '/materials?tab=bank' },
};

const findBtn = (root: ParentNode, text: string) =>
  [...root.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes(text));

async function sendLine(root: ParentNode, text: string) {
  const input = root.querySelector<HTMLTextAreaElement>('.ob-composer textarea')!;
  await setInputValue(input, text);
  await pressKey(input, 'Enter');
  await flushMicrotasks();
}

describe('OnboardingSurface conversational Agent flow', () => {
  afterEach(() => {
    state.interview.mockReset(); state.runJob.mockReset(); state.cancelJob.mockReset(); state.undo.mockReset();
    dismissUndoToast();
  });

  it('runs chip follow-up -> draft preview -> confirm durable job -> undo without form controls', async () => {
    state.interview
      .mockResolvedValueOnce({ ready: false, reply: '想先主攻哪两门学科？', suggestions: ['物理和数学', '英语阅读'] })
      .mockResolvedValueOnce({ ready: true, reply: '整理好了起步方案。', suggestions: ['改成每天 45 分钟'], draft: draftV1 });
    state.runJob.mockResolvedValueOnce(setupResult);
    state.undo.mockResolvedValueOnce({ ok: true, status: 'undone', revertedCount: 8 });
    const onApplied = vi.fn();
    await using view = scoped(await mountComponent(<OnboardingSurface hasModel={true} onApplied={onApplied} />));
    expect(view.container.querySelectorAll('fieldset, input[type="date"], .tv2-icebreaker').length).toBe(0);

    await clickElement(view.container.querySelector<HTMLButtonElement>('.ob-chips button')!);
    await flushMicrotasks();
    expect(state.interview).toHaveBeenCalledTimes(1);
    await clickElement(findBtn(view.container, '物理和数学')!);
    await flushMicrotasks();
    expect(view.container.querySelector('.ob-draft-card')?.textContent).toContain('物理');
    expect(view.container.querySelector('.ob-draft-card')?.textContent).toContain('60');

    await clickElement(findBtn(view.container, '确认并开始建档')!);
    await flushMicrotasks();
    expect(state.runJob).toHaveBeenCalledTimes(1);
    expect(state.runJob.mock.calls[0]?.[0]).toBe('onboarding');
    expect(state.runJob.mock.calls[0]?.[2]).toMatchObject({
      profileText: draftV1.profileSummary, mode: 'llm',
      quickPrefs: {
        subjects: ['物理', '数学'], exams: draftV1.exams, restWeekdays: [6], dailyMinutes: 60, campaign: 'sprint',
      },
    });
    expect(onApplied).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector('.ob-success-card')?.textContent).toContain('2 门学科');

    await clickElement(findBtn(view.container, '撤回')!);
    await flushMicrotasks();
    expect(state.undo).toHaveBeenCalledWith('undo-ob-1');
  });

  it('passes currentDraft on incremental chat revision and guides settings when hasModel is false', async () => {
    const revised: OnboardingInterviewDraft = { ...draftV1, subjects: ['物理'], dailyMinutes: 45 };
    state.interview
      .mockResolvedValueOnce({ ready: true, reply: '初版方案', suggestions: [], draft: draftV1 })
      .mockResolvedValueOnce({ ready: true, reply: '已改成只保留物理', suggestions: [], draft: revised });
    await using view = scoped(await mountComponent(<OnboardingSurface hasModel={true} />));
    await sendLine(view.container, '高二物理和数学');
    await sendLine(view.container, '去掉数学，每天 45 分钟');
    expect(state.interview.mock.calls[1]?.[0]).toMatchObject({ currentDraft: draftV1 });
    expect(view.container.querySelector('.ob-draft-card')?.textContent).toContain('45');

    const onOpenSettings = vi.fn();
    await view.rerender(<OnboardingSurface hasModel={false} onOpenSettings={onOpenSettings} />);
    await clickElement(findBtn(view.container, '去设置连接模型')!);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector<HTMLTextAreaElement>('.ob-composer textarea')?.disabled).toBe(true);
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
    await sendLine(view.container, '物理和数学');
    expect(view.container.querySelector('.ob-draft-card')).not.toBeNull();

    await act(async () => { window.dispatchEvent(new Event(latestKey)); });
    await flushMicrotasks();
    expect(view.container.querySelector('.ob-draft-card')).toBeNull();
    expect(view.container.querySelectorAll('.ob-bubble--user').length).toBe(0);

    await sendLine(view.container, '继续学物理');
    expect(signals[0]?.aborted).toBe(false);
    await act(async () => { window.dispatchEvent(new CustomEvent(AUTH_REQUIRED_EVENT)); });
    await flushMicrotasks();
    expect(signals[0]?.aborted).toBe(true);
    expect(view.container.querySelectorAll('.ob-bubble--user').length).toBe(0);

    await act(async () => { resolvePending({ ready: true, reply: '迟到回复', suggestions: [], draft: draftV1 }); });
    await flushMicrotasks();
    expect(view.container.querySelector('.ob-draft-card')).toBeNull();
    expect(view.container.textContent).not.toContain('迟到回复');

    state.interview.mockResolvedValueOnce({ ready: true, reply: '恢复后新方案', suggestions: [], draft: draftV1 });
    await sendLine(view.container, '重新规划');
    expect(view.container.querySelector('.ob-draft-card')).not.toBeNull();
    await act(async () => { window.dispatchEvent(new CustomEvent(AUTH_RESTORED_EVENT)); });
    await flushMicrotasks();
    expect(view.container.querySelector('.ob-draft-card')).toBeNull();
  });

  it('preserves a new request when stopping and resending immediately (requestSeq guard)', async () => {
    let settleFirst!: (v: OnboardingInterviewResponse) => void;
    let settleSecond!: (v: OnboardingInterviewResponse) => void;
    let secondDelta: ((d: string) => void) | undefined;
    state.interview
      .mockImplementationOnce(() => new Promise<OnboardingInterviewResponse>(r => { settleFirst = r; }))
      .mockImplementationOnce((_req, opts) => {
        secondDelta = opts?.onDelta;
        return new Promise<OnboardingInterviewResponse>(r => { settleSecond = r; });
      });
    await using view = scoped(await mountComponent(<OnboardingSurface hasModel={true} />));
    await sendLine(view.container, '第一句');
    await clickElement(findBtn(view.container, '停止生成')!);
    await flushMicrotasks();
    await sendLine(view.container, '第二句');
    await act(async () => { secondDelta?.('第二轮流式预览'); });
    await flushMicrotasks();

    await act(async () => { settleFirst({ ready: false, reply: '过期回复', suggestions: [] }); });
    await flushMicrotasks();
    expect(view.container.querySelector('.ob-stream-preview')?.textContent).toContain('第二轮流式预览');

    await act(async () => { settleSecond({ ready: false, reply: '第二轮完成', suggestions: [] }); });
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
    await sendLine(firstView.container, '学物理');
    await clickElement(findBtn(firstView.container, '确认并开始建档')!);
    await flushMicrotasks();
    expect(commitSignal?.aborted).toBe(false);
    await firstView.unmount();
    expect(commitSignal?.aborted).toBe(true);
    expect(state.cancelJob).not.toHaveBeenCalled();

    state.interview.mockResolvedValueOnce({ ready: true, reply: '初版方案', suggestions: [], draft: draftV1 });
    state.runJob.mockResolvedValueOnce({ ...setupResult, expiresAtMs: Date.now() + 10_000 });
    state.undo.mockResolvedValueOnce({ ok: true, status: 'undone', revertedCount: 8 });
    const onApplied = vi.fn();
    await using toastView = scoped(await mountComponent(<UndoToastHost />));
    const pageView = await mountComponent(<OnboardingSurface hasModel={true} onApplied={onApplied} />);
    await sendLine(pageView.container, '学物理');
    await clickElement(findBtn(pageView.container, '确认并开始建档')!);
    await flushMicrotasks();
    await pageView.unmount();
    await flushMicrotasks();

    await clickElement(toastView.container.querySelector<HTMLButtonElement>('.m3-toast-undo')!);
    await flushMicrotasks();
    expect(state.undo).toHaveBeenCalledWith('undo-ob-1');
    expect(onApplied).toHaveBeenCalledTimes(2);
  });
});

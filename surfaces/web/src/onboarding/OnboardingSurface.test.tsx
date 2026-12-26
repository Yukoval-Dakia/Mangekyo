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

const plan = (reply: string, draft = draftV1, suggestions: string[] = []) => ({
  ready: true, reply, draft: structuredClone(draft), suggestions,
});
const undo = { ok: true, status: 'undone', revertedCount: 8 };

async function interview(onApplied = vi.fn()) {
  const view = scoped(await mountComponent(<OnboardingSurface hasModel onApplied={onApplied} />));
  const { container } = view;
  const click = (label: string) => clickElement(
    [...container.querySelectorAll('button')].find(b => b.textContent?.includes(label))!,
  );
  const send = async (text: string) => {
    const input = container.querySelector<HTMLTextAreaElement>('.ob-composer textarea')!;
    await setInputValue(input, text);
    await pressKey(input, 'Enter');
  };
  return { ...view, send, click, onApplied, draft: () => container.querySelector('.ob-draft-card') };
}

describe('OnboardingSurface conversational Agent flow', () => {
  afterEach(() => {
    for (const mock of Object.values(state)) mock.mockReset();
    dismissUndoToast();
  });

  it.each([2, 5])('MAN-499 确认 %i 科建档，核对考试范围、回执和撤回', async count => {
    const subjects = ['物理', '数学', '化学', '英语', '生物'].slice(0, count);
    const exams = count === 2 ? draftV1.exams : ['月考', '期中', '期末'].map((title, i) => ({
      title, date: `2026-0${5 + i}-20`, subjects: [subjects.slice(0, 2), subjects, []][i]!,
    }));
    const applied = { ...setupResult.applied, disciplineCount: count, subjects: [...subjects] };
    state.interview
      .mockResolvedValueOnce({ ready: false, reply: '想先主攻哪两门学科？', suggestions: ['物理和数学', '英语阅读'] })
      .mockResolvedValueOnce(plan('整理好了起步方案。', { ...draftV1, subjects, exams }, ['改成每天 45 分钟']));
    state.runJob.mockResolvedValueOnce({ ...setupResult, applied });
    state.undo.mockResolvedValueOnce(undo);
    await using view = await interview();
    expect(view.container.querySelectorAll('fieldset, input[type="date"], .tv2-icebreaker').length).toBe(0);

    await clickElement(view.container.querySelector<HTMLButtonElement>('.ob-chips button')!);
    expect(state.interview).toHaveBeenCalledTimes(1);
    await view.click('物理和数学');
    for (const subject of subjects) expect(view.draft()?.textContent).toContain(subject);
    expect(view.draft()?.textContent).toContain('60');
    expect(state.runJob).not.toHaveBeenCalled();
    await view.click('确认并开始建档');
    expect(state.runJob).toHaveBeenCalledTimes(1);
    expect(state.runJob.mock.calls[0]?.[0]).toBe('onboarding');
    expect(state.runJob.mock.calls[0]?.[2]).toMatchObject({
      profileText: draftV1.profileSummary, mode: 'llm',
      quickPrefs: { subjects, exams, restWeekdays: [6], dailyMinutes: 60, campaign: 'sprint' },
    });
    expect(view.onApplied).toHaveBeenCalledTimes(1);
    const success = view.container.querySelector('.ob-success-card')?.textContent;
    expect(success).toContain(`${count} 门学科`);
    expect(success).toContain(subjects.join('、'));
    await view.click('撤回');
    expect(state.undo).toHaveBeenCalledWith('undo-ob-1');
  });

  it('passes currentDraft on incremental chat revision and guides settings when hasModel is false', async () => {
    const revised: OnboardingInterviewDraft = { ...draftV1, subjects: ['物理'], dailyMinutes: 45 };
    state.interview
      .mockResolvedValueOnce(plan('初版方案'))
      .mockResolvedValueOnce(plan('已改成只保留物理', revised));
    await using view = await interview();
    await view.send('高二物理和数学');
    await view.send('去掉数学，每天 45 分钟');
    expect(state.interview.mock.calls[1]?.[0]).toMatchObject({ currentDraft: draftV1 });
    expect(view.container.querySelector('.ob-draft-card')?.textContent).toContain('45');

    const onOpenSettings = vi.fn();
    await view.rerender(<OnboardingSurface hasModel={false} onOpenSettings={onOpenSettings} />);
    await view.click('去设置连接模型');
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector<HTMLTextAreaElement>('.ob-composer textarea')?.disabled).toBe(true);
    await view.rerender(<OnboardingSurface hasModel={false} />);
    expect(view.container.querySelector('a[href="/me?section=models"]')).not.toBeNull();
  });

  it('aborts in-flight requests and clears drafts on deletion watermark and AUTH_REQUIRED_EVENT', async () => {
    const pending = Promise.withResolvers<OnboardingInterviewResponse>();
    state.interview.mockResolvedValueOnce(plan('方案已整理')).mockReturnValueOnce(pending.promise);
    await using view = await interview();
    const reset = async (event: Event) => {
      await act(() => { window.dispatchEvent(event); });
      expect(view.draft()).toBeNull();
      expect(view.container.querySelectorAll('.ob-bubble--user')).toHaveLength(0);
    };
    await view.send('物理和数学');
    expect(view.draft()).not.toBeNull();
    await reset(new Event(latestKey));
    await view.send('继续学物理');
    const signal = state.interview.mock.calls[1]![1].signal;
    expect(signal.aborted).toBe(false);
    await reset(new CustomEvent(AUTH_REQUIRED_EVENT));
    expect(signal.aborted).toBe(true);
    await act(() => pending.resolve(plan('迟到回复')));
    expect(view.draft()).toBeNull();
    expect(view.container.textContent).not.toContain('迟到回复');
    state.interview.mockResolvedValueOnce(plan('恢复后新方案'));
    await view.send('重新规划');
    expect(view.draft()).not.toBeNull();
    await reset(new CustomEvent(AUTH_RESTORED_EVENT));
  });

  it('preserves a new request when stopping and resending immediately (requestSeq guard)', async () => {
    const first = Promise.withResolvers<OnboardingInterviewResponse>();
    const second = Promise.withResolvers<OnboardingInterviewResponse>();
    state.interview.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await using view = await interview();
    await view.send('第一句');
    await view.click('停止生成');
    await view.send('第二句');
    await act(() => { state.interview.mock.calls[1]![1].onDelta('第二轮流式预览'); });
    await act(() => first.resolve({ ready: false, reply: '过期回复', suggestions: [] }));
    expect(view.container.querySelector('.ob-stream-preview')?.textContent).toContain('第二轮流式预览');
    await act(() => second.resolve({ ready: false, reply: '第二轮完成', suggestions: [] }));
    expect(view.container.textContent).toContain('第二轮完成');
    expect(view.container.textContent).not.toContain('过期回复');
  });

  it('aborts only client commit stream on unmount and allows global UndoToast undo after leaving', async () => {
    state.interview.mockResolvedValue(plan('初版方案'));
    state.runJob.mockReturnValueOnce(new Promise(() => {}));
    const submit = async () => {
      const page = await interview();
      await page.send('学物理');
      await page.click('确认并开始建档');
      return page;
    };
    await using firstView = await submit();
    const commitSignal = state.runJob.mock.calls[0]![3].signal;
    expect(commitSignal?.aborted).toBe(false);
    await firstView.unmount();
    expect(commitSignal?.aborted).toBe(true);
    expect(state.cancelJob).not.toHaveBeenCalled();

    state.runJob.mockResolvedValueOnce({ ...setupResult, expiresAtMs: Date.now() + 10_000 });
    state.undo.mockResolvedValueOnce(undo);
    await using toastView = scoped(await mountComponent(<UndoToastHost />));
    await using pageView = await submit();
    await pageView.unmount();
    await flushMicrotasks();

    await clickElement(toastView.container.querySelector<HTMLButtonElement>('.m3-toast-undo')!);
    expect(state.undo).toHaveBeenCalledWith('undo-ob-1');
    expect(pageView.onApplied).toHaveBeenCalledTimes(2);
  });
});

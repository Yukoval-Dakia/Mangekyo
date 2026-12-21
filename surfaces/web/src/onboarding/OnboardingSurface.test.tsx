// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clickElement, flushMicrotasks, mountComponent, pressKey, scoped, setInputValue,
} from '../__tests__/dom-harness.ts';
import type { OnboardingInterviewDraft, OnboardingRunResult } from '../api.ts';
import { OnboardingSurface } from './OnboardingSurface.tsx';

const state = vi.hoisted(() => ({
  interview: vi.fn(),
  runJob: vi.fn(),
  undo: vi.fn(),
}));

vi.mock('../api', async importOriginal => {
  const actual = await importOriginal<typeof import('../api.ts')>();
  return {
    ...actual,
    runOnboardingInterviewStream: state.interview,
    runDurableJob: state.runJob,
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
    state.undo.mockReset();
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
  });
});

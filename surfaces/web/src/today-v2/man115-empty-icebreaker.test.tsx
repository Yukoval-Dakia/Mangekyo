// @vitest-environment happy-dom
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
import { EmptyIcebreaker } from '../onboarding/EmptyIcebreaker.tsx';
import { OnboardingSurface } from '../onboarding/OnboardingSurface.tsx';
import { dismissUndoToast, UndoToastHost } from '../ui/UndoToast.tsx';
import { TodayEmptyStart } from './TodayTasks.tsx';

const id = '01ARZ3NDEKTSV4RRFFQ69G5FA0';
const saved = {
  id, revision: 3, title: '物理卷', purposePreset: 'save_only',
  captureReceipt: { state: 'saved_only', canUpgradeToLearning: true },
};
const learning = {
  ...saved, revision: 5, purposePreset: 'learning', fullText: '第 1 题，求斜面的支持力。',
  captureReceipt: {
    state: 'learning', fragmentKind: 'single_question', fragmentLabel: '一道题', extractionPending: false,
    matchedConcept: { id: null, title: '斜面受力', isNewTopic: true },
    suggestedActions: [{ kind: 'practice_focus', label: '从这道题开始练' }],
  },
};
const state = vi.hoisted(() => ({
  apiPost: vi.fn(), apiFetch: vi.fn(), run: vi.fn(), undo: vi.fn(), requestId: vi.fn(),
}));

vi.mock('../api', async importOriginal => ({
  ...await importOriginal<typeof import('../api.ts')>(),
  apiPost: state.apiPost, apiFetch: state.apiFetch, runDurableJob: state.run, undoOnboarding: state.undo,
  requestId: state.requestId, submissionId: () => 'sub-man115',
}));
vi.mock('../deletion-watermark', async importOriginal => ({
  ...await importOriginal<typeof import('../deletion-watermark.ts')>(),
  bindDeletionWatermark: () => 'wm-1', synchronizeDeletion: async () => 'wm-1', verifyGenerationReceipt: () => {},
}));

const button = (container: HTMLElement, label: string) =>
  Array.from(container.querySelectorAll('button')).find(el => el.textContent?.includes(label));
const props = {
  emptyLibrary: true, hasGoal: false, hasModel: false, authoringToday: false, authoringTodayError: null,
  onAuthorTodayPaper: () => {}, navigateTo: () => {},
};
const upgrade = '让教研团开始读这份材料';
const hint = '三十天后的物理期中，电磁感应最卡';

afterEach(() => {
  dismissUndoToast();
  vi.resetAllMocks();
});

describe('MAN-115 空库原位开始', () => {
  it('两个入口共用双路首屏，无问卷、模式选择和示例课程', () => {
    for (const entry of [<TodayEmptyStart {...props} />, <OnboardingSurface hasModel={false} />]) {
      const html = renderToStaticMarkup(entry);
      expect(html).toContain('今天从一份材料，或一句目标开始');
      expect(html).toContain('先存好');
      expect(html.match(/开始准备/g)).toHaveLength(1);
      expect(html).toContain('这周想把函数的单调性理清楚');
      expect(html).toContain(hint);
      expect(html).not.toMatch(/<select|学习档案描述|智能建档|离线快速建档|开始快速设置|学习档案快速建档|内置三分钟练习/);
    }
  });

  it('MAN-269 空库已有目标时可以沿用目标继续准备', async () => {
    const goalText = '先练会画受力图';
    state.requestId.mockReturnValue('man269-recover');
    let fail!: (reason: Error) => void;
    state.run.mockImplementationOnce(async (_kind, _id, _input, options) => {
      options.onJob({ id: 'existing-job', status: 'running', stage: 'writing_workspace' });
      return new Promise((_resolve, reject) => { fail = reject; });
    });
    const view = await mountComponent(<TodayEmptyStart {...props} hasGoal hasModel goalText={goalText} postExamRecovery />);
    expect(view.container.textContent).toContain('继续完善初始化');
    expect(view.container.textContent).not.toContain('你的学习空间已就绪');
    expect(view.container.querySelector<HTMLInputElement>('input[aria-label="一句话学习目标"]')!.value).toBe(goalText);
    await clickElement(button(view.container, '继续准备')!);
    expect(state.run).toHaveBeenCalledWith('onboarding', 'man269-recover', {
      profileText: goalText, timeZone: expect.any(String), mode: 'auto',
    }, expect.anything());
    expect(view.container.textContent).toContain('正在准备起步计划');
    expect(view.container.textContent).not.toContain('writing_workspace');
    await act(async () => { fail(new Error('暂时没能准备好学习计划。可以再试一次。')); });
    expect(view.container.textContent).toContain('可以再试一次');
    await view.rerender(<TodayEmptyStart {...props} emptyLibrary={false} hasGoal hasModel goalText={goalText} />);
    expect(view.container.textContent).toContain('你的学习空间已就绪');
    expect(view.container.textContent).not.toContain('继续完善初始化');
    await view.unmount();
  });

  it.each(['drop', 'paste'])('%s 保存原件，刷新材料库后仍能原位授权并看到首卡', async eventName => {
    state.apiFetch.mockResolvedValue({ ok: true, json: async () => saved });
    state.apiPost.mockResolvedValue(learning);
    const refresh = vi.fn();
    const view = await mountComponent(<TodayEmptyStart {...props} onLibrarySaved={refresh} />);
    const area = view.container.querySelector('textarea')!;
    const file = new File(['物理卷'], '物理卷.pdf', { type: 'application/pdf' });
    const event = new Event(eventName, { bubbles: true, cancelable: true });
    Object.defineProperty(event, eventName === 'drop' ? 'dataTransfer' : 'clipboardData', { value: { files: [file] } });
    await act(async () => { area.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    await clickElement(button(view.container, '先存好')!);
    await flushMicrotasks();

    expect(state.apiFetch).toHaveBeenCalledTimes(1);
    const [url, init] = state.apiFetch.mock.calls[0] as [string, { method: string; body: FormData }];
    expect(url).toBe('/api/intake');
    expect(init.method).toBe('POST');
    expect(init.body.get('purposePreset')).toBe('save_only');
    expect(init.body.get('extraction')).toBe('local');
    expect(init.body.get('deletionWatermark')).toBe('wm-1');
    expect((init.body.get('file') as File).name).toBe(file.name);
    expect(refresh).toHaveBeenCalledOnce();
    await view.rerender(<TodayEmptyStart {...props} emptyLibrary={false} onLibrarySaved={refresh} />);
    expect(state.apiPost).not.toHaveBeenCalled();
    expect(view.container.textContent).toContain('尚未识别');
    expect(view.container.querySelectorAll('.m3-btn--filled')).toHaveLength(1);
    await clickElement(button(view.container, upgrade)!);
    expect(state.apiPost).toHaveBeenCalledWith(`/materials/${id}/enable-learning`, { expectedRev: 3 }, expect.anything());
    expect(view.container.textContent).toContain('斜面受力');
    expect(view.container.textContent).toContain('从这道题开始练');
    expect(button(view.container, upgrade)).toBeUndefined();
    await clickElement(button(view.container, '收好了')!);
    expect(view.container.textContent).toContain('写一条笔记');
    expect(view.container.textContent).not.toContain('生成一份练习');
    await view.unmount();
  });

  it('保留文本原件，回执不匹配时不显示其他人的学习卡', async () => {
    state.apiFetch.mockResolvedValue({ ok: true, json: async () => saved });
    state.apiPost.mockResolvedValue({ ...learning, id: 'other' });
    const view = await mountComponent(<EmptyIcebreaker />);
    const text = '今天讲的斜面受力还不懂';
    await setInputValue(view.container.querySelector('textarea')!, text);
    await clickElement(button(view.container, '先存好')!);
    const body = state.apiFetch.mock.calls[0]![1].body as FormData;
    expect(await (body.get('file') as File).text()).toBe(text);
    await clickElement(button(view.container, upgrade)!);
    expect(view.container.textContent).not.toContain('从这道题开始练');
    expect(button(view.container, upgrade)).toBeDefined();
    await view.unmount();
  });

  it('示例可微调，断线重试复用请求，自动建成后即使首屏卸载仍可撤回', async () => {
    state.requestId.mockReturnValueOnce('req-man115').mockReturnValue('different');
    state.run.mockRejectedValueOnce(new Error('连接中断')).mockResolvedValueOnce({
      applied: { questionCount: 1 }, undoToken: 'u', expiresAtMs: Date.now() + 10_000, honestyNote: '已按离线规则准备。',
    });
    const refresh = vi.fn();
    const screen = (done: boolean) => <>
      {!done && <TodayEmptyStart {...props} onLibrarySaved={refresh} />}
      <UndoToastHost />
    </>;
    const view = await mountComponent(screen(false));
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    expect(view.container.textContent).toContain('随时接入模型');
    expect(view.container.textContent).not.toContain('打开设置');
    await clickElement(button(view.container, hint)!);
    const input = view.container.querySelector<HTMLInputElement>('input[aria-label="一句话学习目标"]')!;
    expect(input.value).toBe(hint);
    expect(state.run).not.toHaveBeenCalled();
    await setInputValue(input, '想把电磁感应理清楚');
    await setInputValue(view.container.querySelector<HTMLInputElement>('details input')!, '物理、电子工程');
    await clickElement(button(view.container, '开始准备')!);
    await clickElement(button(view.container, '开始准备')!);
    expect(state.run).toHaveBeenCalledTimes(2);
    for (const call of state.run.mock.calls) {
      expect(call).toEqual(['onboarding', 'req-man115', {
        profileText: '想把电磁感应理清楚', quickPrefs: { subjects: ['物理', '电子工程'] }, timeZone: expect.any(String), mode: 'auto',
      }, expect.anything()]);
    }
    expect(refresh).toHaveBeenCalledOnce();
    await view.rerender(screen(true));
    expect(view.container.textContent).toContain('已准备好起步计划');
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    await clickElement(button(view.container, '撤回')!);
    expect(state.undo).toHaveBeenCalledWith('u');
    expect(refresh).toHaveBeenCalledTimes(2);
    await view.unmount();
  });
});

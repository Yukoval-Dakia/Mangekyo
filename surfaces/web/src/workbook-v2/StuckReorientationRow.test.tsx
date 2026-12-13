// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import * as deletion from '../deletion-watermark.ts';
import { useWorkbookPresentation } from '../workbook-presentation.tsx';
import { FocusedQuestionCard } from './FocusedQuestionCard.tsx';
import { WorkbookSurface } from './WorkbookSurface.tsx';
import * as api from './api.ts';
import type { WorkbookV2Assessment, WorkbookV2Detail } from './types.ts';

const offer = { line: '这题属于「能量守恒」母题 · 本阶段值得打通', exits: { bypass: '先绕开，记一笔', push: '那就打通它' }, token: 'offer' };
const receipt = { recorded: true as const, itemId: 'item', id: 'help', paperRev: 3, level: 'hint_l1' as const };
const onCite = vi.fn();
const mount = (ladder = false) => mountComponent(
  <FocusedQuestionCard paperId="paper" paperRev={3} index={0} total={1} attemptId="attempt" attemptRev={2}
    question={{ id: 'item', kind: 'exact', prompt: '求速度', selfCheck: false }} answer="" onAnswer={() => {}}
    submitted disabled onCite={onCite} hintLadder={ladder ? { l1: '先看系统边界' } : undefined} stuckReorientation={offer} />,
);
beforeEach(() => {
  vi.spyOn(api, 'loadDualBacktrace').mockRejectedValue(new Error('无回溯'));
  vi.spyOn(api, 'loadTakeawayReview').mockRejectedValue(new Error('无复盘'));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 10, 10));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  onCite.mockReset();
});

it('MAN-301 自查和找茬只交给同伴题干及本次作答引用，不附上解析', async () => {
  const view = await mountComponent(
    <FocusedQuestionCard paperId="paper" paperRev={3} index={0} total={1} attemptId="attempt" attemptRev={2}
      question={{ id: 'item', kind: 'exact', prompt: '求速度', selfCheck: false }} answer="" onAnswer={() => {}}
      feedback={{ questionId: 'item', result: 'incorrect', explanation: '隐藏的解法' }} submitted onCite={onCite} />,
  );
  try {
    expect(onCite).not.toHaveBeenCalled();
    for (const label of ['10 秒自查', '推理找茬']) {
      const button = [...view.container.querySelectorAll('button')].find(b => b.textContent?.includes(label));
      await clickElement(button!);
      expect(onCite).toHaveBeenLastCalledWith(expect.objectContaining({
        paperId: 'paper', itemId: 'item', currentObject: { kind: 'attempt', id: 'attempt', rev: 2 },
        focusLabel: label, excerpt: expect.stringContaining('求速度'),
      }));
    }
    expect(JSON.stringify(onCite.mock.calls)).not.toContain('隐藏的解法');
  } finally { await view.unmount(); }
});

it('单行安静引子，只展示两个原位出口，放行回执后提供记忆撤销入口', async () => {
  const save = vi.spyOn(api, 'bypassStuck').mockResolvedValue({ recorded: true, undo_token: 'undo' });
  const view = await mount();
  try {
    const rows = view.container.querySelectorAll('.wbv2-reorientation');
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.querySelector('span')?.textContent).toBe(offer.line);
    expect(row.textContent).not.toMatch(/[\d\n]|倒计时|排名|分数|落后/);
    expect(row.querySelector('form, input, dialog, [role=dialog], textarea')).toBeNull();
    const buttons = row.querySelectorAll('button');
    expect([...buttons].map(b => b.textContent)).toEqual(Object.values(offer.exits));
    await clickElement(buttons[0]!);
    expect(save).toHaveBeenCalledWith('paper', {
      paperRev: 3, itemId: 'item', attemptRef: { id: 'attempt', rev: 2 }, timeZone: expect.any(String), token: 'offer',
    });
    expect(view.container.querySelector('.wbv2-reorientation')).toBeNull();
    expect(view.container.querySelector('a[href="/me/memory"]')).toBeTruthy();
  } finally { await view.unmount(); }
});

it.each([true, false])('打通直接打开最小提示或携本次作答进入同伴，既有提示 %s', async ladder => {
  const hint = vi.spyOn(api, 'recordHintExposure').mockResolvedValue(ladder ? { ...receipt, text: '先看系统边界' } : receipt);
  const view = await mount(ladder);
  try {
    await clickElement(view.container.querySelectorAll<HTMLButtonElement>('.wbv2-reorientation button')[1]!);
    expect(hint).toHaveBeenCalledWith('paper', {
      paperRev: 3, itemId: 'item', level: 'hint_l1', ...(!ladder && { companionPrompt: true }),
    });
    expect(view.container.querySelector('.wbv2-reorientation')).toBeNull();
    if (ladder) {
      expect(view.container.textContent).toContain('先看系统边界');
      expect(onCite).not.toHaveBeenCalled();
    } else {
      expect(onCite).toHaveBeenCalledWith(expect.objectContaining({
        paperId: 'paper', itemId: 'item', currentObject: { kind: 'attempt', id: 'attempt', rev: 2 },
        excerpt: expect.stringMatching(/只给这一步.*\n.*求速度/),
      }));
    }
  } finally { await view.unmount(); }
});

it('只消费当前单题前台展示回执，切题立即移除旧定位', async () => {
  const request = vi.spyOn(transport, 'api')
    .mockResolvedValueOnce({ permit: 'permit' })
    .mockResolvedValueOnce({ recorded: true, stuckReorientation: offer })
    .mockResolvedValueOnce({ permit: 'next' });
  const frames: FrameRequestCallback[] = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback));
  function Display({ item }: { item: string }) {
    const binding = { kind: 'question' as const, attempt: { id: 'attempt', rev: 2 } };
    const result = useWorkbookPresentation('paper', 3, [item], binding);
    return <span>{result.stuckReorientation?.line}</span>;
  }
  const view = await mountComponent(<Display item="item" />);
  try {
    expect(view.container.textContent).toBe('');
    await act(async () => { frames.shift()!(0); frames.shift()!(16); });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]?.[1]?.body).toMatchObject({
      kind: 'question', phase: 'displayed', items: ['item'], timeZone: expect.any(String), permit: 'permit',
    });
    expect(view.container.textContent).toBe(offer.line);
    await view.rerender(<Display item="next" />);
    expect(view.container.textContent).toBe('');
  } finally { await view.unmount(); }
});

it('异步批改变为错题后沿用既有许可复核展示回执并原位呈现定位', async () => {
  vi.spyOn(deletion, 'synchronizeDeletion').mockResolvedValue('wm-1');
  vi.spyOn(api, 'loadReviewActions').mockResolvedValue({ selfEvaluations: {}, appeals: {} });
  vi.spyOn(api, 'loadFaultPatterns').mockResolvedValue({ patterns: [], quietMode: true });
  const frames: FrameRequestCallback[] = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback));
  const flushFrames = async () => {
    while (frames.length) {
      const next = frames.shift()!;
      await act(async () => { next(16); await Promise.resolve(); await Promise.resolve(); });
    }
  };
  const question = { id: 'q1', kind: 'rubric' as const, prompt: '推导能量守恒', selfCheck: false, rubricVersion: 'v1' };
  const baseAttempt = {
    id: 'att2', rev: 1, requestId: 'req2', submittedAt: '2026-12-10T02:00:00.000Z',
    paperRev: 3, questions: [question], answers: { q1: '只写了公式' },
    feedback: [{ questionId: 'q1', result: 'pending', answer: '只写了公式' }],
    assessments: [] as readonly WorkbookV2Assessment[],
  };
  const initialPaper: WorkbookV2Detail = { id: 'paper', title: '力学卷', revision: 3, questions: [question], attempts: [baseAttempt] };
  const gradedPaper: WorkbookV2Detail = {
    ...initialPaper,
    attempts: [{
      ...baseAttempt,
      assessments: [{ id: 'asm1', questionId: 'q1', verdict: 'incorrect', feedback: '漏掉边界条件', evidence: [] }],
    }],
  };
  const assess = vi.spyOn(api, 'assessRubric').mockResolvedValue(gradedPaper);
  const presentationCalls: Array<Record<string, unknown>> = [];
  let displayedCount = 0;
  vi.spyOn(transport, 'api').mockImplementation((async (path: string, init?: { body?: unknown }) => {
    if (path.endsWith('/presentation')) {
      const body = init?.body as Record<string, unknown>;
      presentationCalls.push(body);
      if (body.phase === 'permit') return { permit: 'permit-rubric' };
      if (!body.attemptRef) return { recorded: true };
      displayedCount++;
      return displayedCount === 1 ? { recorded: true } : { recorded: true, stuckReorientation: offer };
    }
    if (path.includes('/reading-context')) return { paperRev: 3, attemptRef: { id: 'att2', rev: 1 }, items: [] };
    return {};
  }) as typeof transport.api);
  const settings = {
    status: 'ready' as const,
    data: {
      routes: { assessment: 'review' },
      providers: [{ id: 'review', baseUrl: 'https://model.example', model: 'm1', hasKey: true }],
    },
    reload: () => {},
  } as unknown as Parameters<typeof WorkbookSurface>[0]['modelSettings'];
  const view = await mountComponent(
    <WorkbookSurface paperId="paper" initialPaper={initialPaper} modelSettings={settings} onCiteToCompanion={onCite} />,
  );
  try {
    await flushFrames();
    const attemptCalls = () => presentationCalls.filter(c => Boolean(c.attemptRef));
    expect(view.container.querySelector('.wbv2-reorientation')).toBeNull();
    expect(attemptCalls().filter(c => c.phase === 'permit')).toHaveLength(1);
    expect(attemptCalls().filter(c => c.phase === 'displayed')).toHaveLength(1);
    const trigger = [...view.container.querySelectorAll('button')].find(b => b.textContent === '批改');
    expect(trigger).toBeTruthy();
    await clickElement(trigger!);
    expect(assess).not.toHaveBeenCalled();
    expect(view.container.textContent).toContain('题目、你的作答和参考要点');
    expect(view.container.textContent).toContain('可能产生费用');
    const target = view.container.querySelector('.wbv2-assessment-target');
    expect(target?.querySelector('strong')?.textContent).toBe('m1');
    expect(target?.querySelector('small')?.textContent).toBe('https://model.example');
    const confirm = [...view.container.querySelectorAll('button')].find(b => b.textContent?.includes('确认批改'));
    expect(confirm).toBeTruthy();
    await clickElement(confirm!);
    expect(assess).toHaveBeenCalledTimes(1);
    await flushFrames();
    expect(attemptCalls().filter(c => c.phase === 'permit')).toHaveLength(1);
    expect(attemptCalls().filter(c => c.phase === 'displayed')).toHaveLength(2);
    expect(view.container.querySelector('.wbv2-reorientation span')?.textContent).toBe(offer.line);
  } finally { await view.unmount(); }
});

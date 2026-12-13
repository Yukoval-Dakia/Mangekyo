// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import { useWorkbookPresentation } from '../workbook-presentation.tsx';
import { FocusedQuestionCard } from './FocusedQuestionCard.tsx';
import * as api from './api.ts';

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

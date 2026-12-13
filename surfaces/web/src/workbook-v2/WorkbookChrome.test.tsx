// @vitest-environment happy-dom
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import { clickElement, mountComponent, pressKey } from '../__tests__/dom-harness';
import bank from '../materials-v2/QuestionBankTab.tsx?raw';
import drawing from '../presentation/mkx/MkxDrawLayer.tsx?raw';
import { WorkbookHeader } from './WorkbookChrome';
import chrome from './WorkbookChrome.tsx?raw';
import type { WorkbookV2Attempt } from './types';

it('MAN-333 补题、作图层和作答历史不再使用原生下拉框', () => {
  for (const [name, source] of Object.entries({ bank, drawing, chrome })) {
    expect(source, name).not.toContain('<select');
  }
});

async function review(count: number) {
  const attempts = Array.from({ length: count }, (_, i) => ({
    id: 'a' + i, requestId: 'r' + i, submittedAt: '2026-12-09T00:00:00.000Z',
    formalAssessment: { state: 'scored', score: { earned: count - i, maximum: 10 } },
  }));
  const select = vi.fn();
  function Review() {
    const [current, setCurrent] = useState<WorkbookV2Attempt>(attempts[0]!);
    return <WorkbookHeader paperId="p" paper={{ id: 'p', title: '复习', questions: [], attempts }}
      sitting={null} submittedAttempt={current} answeredCount={1} total={1} singleQuestionOnly={false}
      busy={false} preSubmitOpen={false} busyAction={false} watermarkReady retryIds={[]} reviewHeadingRef={{ current: null }}
      onSelectAttempt={attempt => { select(attempt); setCurrent(attempt); }} onContinueDraft={vi.fn()}
      onRequestDiscard={vi.fn()} onStartRedo={vi.fn()} onRefreshPaper={vi.fn()} onJumpToQuestion={vi.fn()} />;
  }
  const view = await mountComponent(<Review />);
  const history = view.container.querySelector('[aria-label="作答历史"]')!;
  const pills = () => [...history.querySelectorAll('button')];
  return { ...view, attempts, select, pills };
}

it('MAN-333 四次作答直接平铺，按原顺序显示分数并切换当前作答', async () => {
  const { unmount, attempts, select, pills } = await review(4);
  try {
    expect(pills().map(b => b.textContent)).toEqual([4, 3, 2, 1].map(n => `第 ${n} 次 · ${n} / 10 分`));
    expect(pills()[0]?.getAttribute('aria-pressed')).toBe('true');
    await clickElement(pills()[3]!);
    expect(select).toHaveBeenCalledWith(attempts[3]);
    expect(pills()[0]?.getAttribute('aria-pressed')).toBe('false');
    expect(pills()[3]?.getAttribute('aria-pressed')).toBe('true');
  } finally { await unmount(); }
});

it('MAN-333 仅平铺最近三次，支持外部点击和 Escape 关闭，收起后保留较早作答的次序和得分', async () => {
  const { unmount, attempts, select, pills } = await review(6);
  try {
    const trigger = pills()[3]!;
    expect(pills()).toHaveLength(4);
    expect(trigger.textContent).toBe('更早记录（+3）');
    await clickElement(trigger);
    expect(pills().slice(4).map(b => b.textContent)).toEqual([3, 2, 1].map(n => `第 ${n} 次 · ${n} / 10 分`));
    await pressKey(pills()[4]!, 'Escape');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
    await clickElement(trigger);
    await clickElement(document.body);
    expect(pills()).toHaveLength(4);
    expect(select).not.toHaveBeenCalled();
    await clickElement(trigger);
    await clickElement(pills()[5]!);
    expect(select).toHaveBeenCalledWith(attempts[4]);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.getAttribute('aria-pressed')).toBe('true');
    expect(trigger.textContent).toContain('第 2 次 · 2 / 10 分');
    await clickElement(trigger);
    expect(pills()[5]?.getAttribute('aria-pressed')).toBe('true');
    await clickElement(pills()[0]!);
    expect(trigger.textContent).toBe('更早记录（+3）');
    expect(trigger.getAttribute('aria-pressed')).toBe('false');
  } finally { await unmount(); }
});

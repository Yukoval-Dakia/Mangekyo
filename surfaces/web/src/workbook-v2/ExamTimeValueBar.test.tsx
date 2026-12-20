// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import { ExamTimeValueBar } from './ExamTimeValueBar.tsx';
import type { ExamTimeValueView } from './types.ts';

type Observed = Extract<ExamTimeValueView, { kind: 'observed' }>;
const viewOf = (id: string, total: number, items: Observed['items']): Observed => ({
  paper: { id: 'p1', rev: 1 }, attempt_ref: { id, rev: 1 }, method_version: 'plan/exam-pacing@2',
  kind: 'observed', total_duration_ms: total, items, summary: `sum-${id}`,
});
it('MAN-559 separates exact proportional strip from touch nav and handles edges', async () => {
  const onJump = vi.fn();
  const skewed = viewOf('a1', 290_000, [
    { item_id: 'q1', position: 1, effective_duration_ms: 261_000, state: 'time-sink' },
    ...Array.from({ length: 29 }, (_, i) => (
      { item_id: `q${i + 2}`, position: i + 2, effective_duration_ms: 1_000, state: 'steady' as const })),
  ]);
  const view = await mountComponent(<ExamTimeValueBar value={skewed} focusedItemId="q1" onJump={onJump} />);
  const segs = () => [...view.container.querySelectorAll<HTMLElement>('.wbv2-time-ratio-seg')];
  const btns = () => [...view.container.querySelectorAll<HTMLButtonElement>('.wbv2-time-segment')];
  expect(view.container.querySelector('.wbv2-time-ratio-bar')?.getAttribute('aria-hidden')).toBe('true');
  expect(view.container.querySelectorAll('.wbv2-time-ratio-bar :is(button,[tabindex])')).toHaveLength(0);
  expect(parseFloat(segs()[0]!.style.width)).toBeCloseTo(90, 5);
  expect(parseFloat(segs()[1]!.style.insetInlineStart)).toBeCloseTo(90, 5);
  expect(parseFloat(segs()[1]!.style.width)).toBeCloseTo((1 / 290) * 100, 5);
  expect(parseFloat(segs()[29]!.style.insetInlineStart) + parseFloat(segs()[29]!.style.width)).toBeCloseTo(100, 5);
  expect(btns()).toHaveLength(30);
  expect(btns()[0]!.getAttribute('aria-label')).toMatch(/1.*4 分 21 秒.*90%/);
  expect(btns()[1]!.getAttribute('aria-label')).toMatch(/2.*1 秒.*0\.3%/);
  await clickElement(btns()[1]!); expect(onJump).toHaveBeenCalledWith('q2');
  const mixed = viewOf('a2', 60_000, [
    { item_id: 'x1', position: 1, effective_duration_ms: 0, state: 'fast-slip' },
    { item_id: 'x2', position: 2, effective_duration_ms: 30_000, state: 'recovered-skip' },
    { item_id: 'x3', position: 3, effective_duration_ms: 30_000, state: 'unknown' },
  ]);
  await view.rerender(<ExamTimeValueBar value={mixed} focusedItemId="x2" onJump={onJump} />);
  expect(segs().map(s => parseFloat(s.style.width))).toEqual([0, 50, 50]);
  expect(btns()[0]!.getAttribute('aria-label')).toMatch(/1.*0 秒.*0%/);
  expect(btns()[1]!.getAttribute('aria-current')).toBe('true');
  await view.rerender(<ExamTimeValueBar value={viewOf('a3', 0, mixed.items)} focusedItemId="x2" onJump={onJump} />);
  expect(view.container.children).toHaveLength(0);
  await view.rerender(<ExamTimeValueBar value={{ ...mixed, kind: 'unknown' }} focusedItemId="x2" onJump={onJump} />);
  expect(view.container.children).toHaveLength(0); await view.unmount();
});

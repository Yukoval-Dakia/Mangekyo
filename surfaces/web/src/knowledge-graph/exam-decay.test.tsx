// @vitest-environment happy-dom
import { createElement } from 'react';
import { expect, it, vi } from 'vitest';
import * as api from '../api.ts';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
import { KnowledgeGraphView } from './KnowledgeGraphView.tsx';
import { normalizeKnowledgeGraphResponse, readGraphExtras } from './normalize.ts';

it('MAN-221 uses server counts at the target, after moving the slider and after returning', async () => {
  const data = {
    ...normalizeKnowledgeGraphResponse({ nodes: [
      { id: 'one', title: '动量', mastery: { status: 'steady', retrievability: 0.9 } },
      { id: 'two', title: '碰撞', mastery: { status: 'unknown', retrievability: null } },
    ] }),
    examTargetDate: '2026-12-14T09:00:00Z',
    examDecay: {
      methodVersion: 'plan/exam-decay-timeline@2',
      daysToTarget: 1, crossingBeforeTargetCount: 1, unknownCount: 1,
      daily: [
        { crossingBeforeTargetCount: 0, unknownCount: 1 },
        { crossingBeforeTargetCount: null, unknownCount: 2 },
      ],
    },
  };
  const traces = vi.spyOn(api, 'api').mockResolvedValue([]);
  const flow = vi.spyOn(api, 'workspaceRecordFlow').mockRejectedValue(new Error('no workspace record'));
  const mounted = await mountComponent(createElement(KnowledgeGraphView, { data, fetchOnMount: false }));
  try {
    const { container } = mounted;
    expect(container.querySelector('input[type=range]')).toBeNull();
    await clickElement([...container.querySelectorAll('button')].find(button => button.textContent === '筛选')!);
    expect(container.textContent).toContain('60% 或以下 1 项');
    expect(container.textContent).toContain('另有 1 项未知');
    const slider = container.querySelector<HTMLInputElement>('input[type=range]')!;
    await setInputValue(slider, '0');
    expect(container.textContent).toContain('保持率预览 · 今天');
    expect(container.textContent).not.toContain('+0 天');
    expect(container.textContent).toContain('60% 或以下 0 项');
    await setInputValue(slider, '1');
    expect(container.textContent).toContain('保持率预测未知');
    const reset = [...container.querySelectorAll('button')].find(button => button.textContent === '回到目标日')!;
    await clickElement(reset);
    expect(container.textContent).toContain('60% 或以下 1 项');
  } finally {
    flow.mockRestore();
    traces.mockRestore();
    await mounted.unmount();
  }
});

it('MAN-221 declines invalid counts and stale exponential previews', () => {
  for (const examDecay of [
    undefined,
    { methodVersion: 'plan/exam-decay-timeline@1', crossingBeforeTargetCount: 4 },
    { methodVersion: 'plan/exam-decay-timeline@2', crossingBeforeTargetCount: -1 },
  ]) expect(readGraphExtras({ examDecay }).target.count).toBeNull();
});

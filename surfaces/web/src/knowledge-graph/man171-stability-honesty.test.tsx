// @vitest-environment happy-dom
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { mountComponent, setInputValue, type MountedHarness } from '../__tests__/dom-harness';
import { KnowledgeGraphView } from './KnowledgeGraphView';
import type { KnowledgeGraphNode } from './types.ts';

let harness: MountedHarness | null = null;

afterEach(async () => {
  await harness?.unmount();
  harness = null;
});

const node = (id: string, title: string, status: 'steady' | 'fading' | 'fragile', retrievability: number, stabilityDays?: number) => ({
  id, rev: 1, title, kind: 'concept' as const,
  mastery: { status, retrievability, independentCount: 1, basisRefs: [] as readonly unknown[] },
  counts: { questions: 0, textbooks: 0, notes: 0, notionBlocks: 0 },
  ...(stabilityDays === undefined ? {} : { stabilityDays }),
});

const graph = (nodes: readonly KnowledgeGraphNode[]) => ({
  asOf: '2026-12-05T00:00:00.000Z', nodes, edges: [], pendingProposals: [],
});

const crossCount = (root: HTMLElement) =>
  root.querySelector('.mc-chip-row')?.textContent?.match(/预计跌破线：(\d+) 项/)?.[1];

describe('MAN-171 knowledge-graph crossingCount honesty', () => {
  it('never counts nodes whose stabilityDays is unknown toward 预计跌破线', async () => {
    harness = await mountComponent(createElement(KnowledgeGraphView, {
      data: graph([
        node('c-steady', '已稳无真值', 'steady', 0.9),
        node('c-fading', '待固无真值', 'fading', 0.9),
        node('c-fragile', '薄弱无真值', 'fragile', 0.9),
      ]),
      fetchOnMount: false,
    }));
    const slider = harness.container.querySelector('input[type="range"]') as HTMLInputElement;
    await setInputValue(slider, '30');
    expect(crossCount(harness.container)).toBe('0');
  });

  it('still counts nodes that carry a real stabilityDays from cognition@6.1', async () => {
    harness = await mountComponent(createElement(KnowledgeGraphView, {
      data: graph([
        node('c-real', '有真值', 'steady', 0.9, 4),
        node('c-bare', '无真值', 'steady', 0.9),
      ]),
      fetchOnMount: false,
    }));
    const slider = harness.container.querySelector('input[type="range"]') as HTMLInputElement;
    await setInputValue(slider, '30');
    expect(crossCount(harness.container)).toBe('1');
  });
});

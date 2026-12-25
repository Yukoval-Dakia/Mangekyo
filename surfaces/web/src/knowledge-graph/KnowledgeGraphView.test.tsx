// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, scoped, setInputValue } from '../__tests__/dom-harness.ts';
import { KnowledgeGraphView } from './KnowledgeGraphView';
import type { KnowledgeGraphResponse } from './types';

function makeGraph(): KnowledgeGraphResponse {
  const node = {
    rev: 1, kind: 'concept' as const, discipline: '物理', textbooks: [], questions: [], sources: [], mistakes: [],
  };
  return {
    asOf: '2026-12-20T00:00:00.000Z',
    nodes: [
      {
        ...node, id: 'c1', title: '$C_3$ 与 $C_5$ 转化', discipline: '生物',
        mastery: { status: 'fading', retrievability: 0.6, independentCount: 1, basisRefs: [] },
        textbooks: [{ id: 'tb1', title: '$C_3$ 暗反应活教材', factType: 'content.textbookPage' }],
      },
      {
        ...node, id: 'c2', title: '$\\frac{x}{t}-t$ 图像分析',
        mastery: { status: 'steady', retrievability: 0.9, independentCount: 2, basisRefs: [] },
      },
      {
        ...node, id: 'c3', title: '纯文本与 $C_3 未闭合表达式',
        mastery: { status: 'unknown', retrievability: null, independentCount: 0, basisRefs: [] },
      },
    ],
    edges: [{ id: 'e1', rev: 1, from: 'c1', to: 'c2', kind: 'prerequisite', status: 'accepted', basisRefs: [] }],
    pendingProposals: [],
  };
}

async function mountGraph(desktop: boolean, data = makeGraph()) {
  const flow = { attempts: [], misconceptions: [], discussions: [] };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(flow));
  const media = window.matchMedia.bind(window);
  vi.spyOn(window, 'matchMedia').mockImplementation(query =>
    Object.defineProperty(media(query), 'matches', { value: desktop && query.includes('840px') }));
  return scoped(await mountComponent(<KnowledgeGraphView data={data} fetchOnMount={false} />));
}

afterEach(() => { vi.restoreAllMocks(); });

describe('MAN-555 KnowledgeGraphView 概念标题行内公式', () => {
  it('列表、桌面详情、相邻概念、关联资源与移动侧栏均渲染行内公式，保留搜索、选中与无嵌套交互', async () => {
    await using desktop = await mountGraph(true);
    const firstRow = desktop.container.querySelector<HTMLButtonElement>('[data-node-id="c1"] .kg-tree-select')!;
    expect(firstRow.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(2);
    expect(firstRow.querySelector('button, a, input, [tabindex]')).toBeNull();
    expect(desktop.container.querySelector('.kg-detail-title .katex')).not.toBeNull();
    expect(desktop.container.querySelector('.kg-resource-title .katex')).not.toBeNull();

    const hop = desktop.container.querySelector<HTMLButtonElement>('.kg-hop-node')!;
    expect(hop.querySelector('.kg-hop-node-title .katex')).not.toBeNull();
    expect(hop.querySelector('button, a, input, [tabindex]')).toBeNull();

    // Plain text and unclosed delimiter fall back safely without throwing or mangling text.
    const unclosedRow = desktop.container.querySelector<HTMLButtonElement>('[data-node-id="c3"] .kg-tree-select')!;
    expect(unclosedRow.querySelector('.katex')).toBeNull();
    expect(unclosedRow.textContent).toContain('$C_3 未闭合表达式');

    // Search still matches original title text, and hop selection navigates cleanly.
    await setInputValue(desktop.container.querySelector<HTMLInputElement>('.kg-search input')!, 'c_3');
    expect(desktop.container.querySelectorAll('.kg-tree-row')).toHaveLength(2);
    await clickElement(hop);
    expect(desktop.container.querySelector('.kg-detail-title')?.textContent).toContain('图像分析');

    // Mobile SideSheet renders math visually while keeping original title as accessible dialog label.
    vi.restoreAllMocks();
    await using mobile = await mountGraph(false);
    await clickElement(mobile.container.querySelector<HTMLButtonElement>('[data-node-id="c2"] .kg-tree-select')!);
    const dialog = document.querySelector<HTMLElement>('aside.m3-sheet[data-open="true"]')!;
    expect(dialog.getAttribute('aria-label')).toBe('$\\frac{x}{t}-t$ 图像分析');
    expect(dialog.querySelector('.m3-sheet-title h2 .katex')).not.toBeNull();
  });
});

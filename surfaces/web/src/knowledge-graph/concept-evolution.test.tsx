// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness';
import * as transport from '../api';
import { KnowledgeGraphView } from './KnowledgeGraphView';
import { normalizeKnowledgeGraphResponse } from './normalize';

const target = { kind: 'textbook', title: '速度讲义', id: 'book', blockId: 'v', rev: 2 };
const source = { kind: 'source', title: '原卷', id: 'raw', factType: 'capture.source' };
const question = { kind: 'question', id: 'q', title: '追及问题' };
const mistake = { kind: 'mistake', id: 'paper#1', paperId: 'paper', title: '月考错题' };
const card = {
  mode: 'compressed', idea: { text: '先看方向。多余一句。', target, canEditInPlace: true },
  steps: [
    { month: '2026-01', kind: 'milestone', text: '独立答对', refs: [question] },
    { month: '2026-02', kind: 'notation', text: '速度｜v ↔ u', refs: [target, source] },
    { month: '2026-02', kind: 'scope', text: '速度｜必考 ↔ 选考', refs: [target, source] },
    { month: '2026-03', kind: 'milestone', text: '不显示第四条', refs: [mistake] },
  ],
  active: [target, question], settled: [source, mistake],
};
const navigate = vi.fn();
const render = (evolution: unknown) => <KnowledgeGraphView onNavigate={navigate} data={normalizeKnowledgeGraphResponse({
  nodes: [{ id: 'c', title: '速度', evolution, questions: [question], sources: [source], textbooks: [target] }],
})} />;
const find = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const button = (label: string) => [...document.querySelectorAll('button')].find(b => b.textContent === label)!;
const setup = (rev = 2) => {
  vi.spyOn(window, 'matchMedia').mockImplementation(query =>
    Object.assign(new EventTarget(), { matches: true, media: query }) as MediaQueryList);
  vi.spyOn(transport, 'workspaceRecordFlow').mockRejectedValue(new Error('暂无记录'));
  vi.spyOn(transport, 'api').mockResolvedValue({
    id: 'book', rev, kind: 'textbook', title: '速度讲义',
    blocks: [{ id: 'v', parentId: null, body: { kind: 'text', text: '[pin:先看方向。] 速度的定义。' } }],
  });
};
afterEach(() => {
  vi.restoreAllMocks();
  navigate.mockClear();
});

it('switches the existing concept detail between compact and three layers, with lazy history and anchored links', async () => {
  setup();
  const view = await mountComponent(render({ mode: 'compact' }));
  try {
    expect(find('.kg-evolution')).toBeNull();
    expect(find('[aria-label="关联题目"]').textContent).toContain('追及问题');
    await view.rerender(render(card));
    expect(find('[aria-label="关联题目"]')).toBeNull();
    expect(find('.kg-idea').textContent).toBe('先看方向。');
    expect(document.querySelectorAll('.kg-step')).toHaveLength(3);
    expect(find('.kg-evolution').textContent).toMatch(/符号与定义.*考纲口径/);
    expect(view.container.textContent).not.toMatch(/不显示第四条|月考错题/);
    const book = find('.kg-step a[href^="/textbooks/"]');
    expect(book.getAttribute('href')).toBe('/textbooks/page#textbook=book&rev=2&block=v');
    await clickElement(book);
    expect(navigate).toHaveBeenCalledWith(book.getAttribute('href'));
    expect(button('历史证据').getAttribute('aria-expanded')).toBe('false');
    await clickElement(button('历史证据'));
    expect(find('[aria-label="仍活跃"]').textContent).toMatch(/速度讲义.*追及问题/);
    expect(find('[aria-label="已跨过沉淀"]').textContent).toMatch(/原卷.*月考错题/);
    for (const href of ['/materials/saved/raw', '/papers/paper', '/materials/records/q']) {
      expect(find(`.kg-evolution section a[href="${href}"]`)).toBeTruthy();
    }
    await clickElement(button('历史证据'));
    expect(button('历史证据').getAttribute('aria-expanded')).toBe('false');
  } finally { await view.unmount(); }
});

it.each([2, 3])('edits only the shown textbook revision and preserves the block body (current rev %i)', async rev => {
  setup(rev);
  const post = vi.spyOn(transport, 'apiFetch').mockImplementation(async (_path, options) => {
    const body = JSON.parse(String(options?.body));
    return Response.json({ ...body, rev: 3 });
  });
  const view = await mountComponent(render(card));
  try {
    await clickElement(button('微调'));
    const field = find('[aria-label="微调我的理解"]') as HTMLInputElement;
    expect(field.value).toBe('先看方向。');
    await setInputValue(field, '速度有方向。');
    if (rev !== 2) {
      expect(button('保存图钉').disabled).toBe(true);
      expect(find('[role="alert"]').textContent).toContain('教材已有更新');
      expect(post).not.toHaveBeenCalled();
      return;
    }
    await act(async () => { field.form!.requestSubmit(); });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]![0]).toBe('/api/textbooks/book');
    expect(JSON.parse(String(post.mock.calls[0]![1]?.body))).toMatchObject({
      expectedRev: 2, edits: [{ kind: 'rewrite', blockId: 'v', body: { text: '[pin:速度有方向。] 速度的定义。' } }],
    });
  } finally { await view.unmount(); }
});

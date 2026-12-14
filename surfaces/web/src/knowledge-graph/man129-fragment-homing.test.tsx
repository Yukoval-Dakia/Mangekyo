// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness';
import * as transport from '../api';
import { MaterialsPage } from '../materials-page';
import { normalizeKnowledgeGraphResponse } from './normalize';

const row = (id: string, title: string, hour: number) => ({
  id, title, capturedAt: `2026-12-11T0${hour}:00:00Z`, kind: '照片', factType: 'activity.textMaterial',
  excerpt: '先看方向', href: '//unsafe.example.com',
});
const items = [row('later', '例题', 8), row('early', '板书', 1)];
const button = (label: string) => [...document.querySelectorAll('button')].find(b => b.textContent === label)!;
const summary = '近三天新交入的 2 处碎片（已归巢）';
const navigate = vi.fn();
const cite = vi.fn();

async function render(rows: unknown[], existing = false) {
  history.replaceState(null, '', '/materials?tab=graph&concept=speed');
  vi.spyOn(window, 'matchMedia').mockImplementation(query =>
    Object.assign(new EventTarget(), { matches: true, media: query }) as MediaQueryList);
  vi.spyOn(transport, 'workspaceRecordFlow').mockRejectedValue(new Error('暂无记录'));
  vi.spyOn(transport, 'api').mockImplementation(async path => {
    if (path === '/knowledge/graph') return { nodes: [{
      id: 'speed', title: '速度', recentHomedFragments: { items: rows },
      textbooks: existing ? [{ id: 'before', title: '旧讲义' }] : [],
    }] };
    return [];
  });
  return mountComponent(<MaterialsPage onNavigate={navigate} onCaptureMaterial={vi.fn()} onCiteToCompanion={cite} materials={[]} />);
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  history.replaceState(null, '', '/materials');
});

it('MAN-129 默认安静折叠，原件按时间排列，串讲带上概念和摘要，并入沿用编书流程', async () => {
  const generate = vi.spyOn(transport, 'generatePersonalTextbook').mockResolvedValue({
    id: 'new', title: '速度', mode: 'full', href: '/textbooks/page#textbook=new', blockCount: 1, basisCount: 2,
  });
  const view = await render(items);
  try {
    expect(button(summary).getAttribute('aria-expanded')).toBe('false');
    expect(view.container.textContent).not.toMatch(/未读|先看方向|收件箱/);
    await clickElement(button(summary));
    const links = [...view.container.querySelectorAll<HTMLAnchorElement>('ol a')];
    expect(links.map(a => a.getAttribute('href'))).toEqual(['/materials/saved/early', '/materials/saved/later']);
    expect(links[0]?.textContent).toContain('照片');
    await clickElement(links[0]!);
    expect(navigate).toHaveBeenCalledWith('/materials/saved/early');
    await clickElement(button('让同伴串讲'));
    expect(cite).toHaveBeenCalledWith(expect.objectContaining({ title: '速度', text: expect.stringMatching(/速度.*串讲.*板书.*先看方向.*例题/s) }));
    await clickElement(button('并入活教材'));
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ conceptId: 'speed', mode: 'full', topic: '速度' }));
    expect(navigate).toHaveBeenCalledWith('/textbooks/page#textbook=new');
  } finally { await view.unmount(); }
});

it('已有教材时说明保留原稿，并允许编写失败后重试', async () => {
  vi.spyOn(transport, 'generatePersonalTextbook').mockRejectedValue(new Error('暂时失败'));
  const view = await render(items, true);
  try {
    await clickElement(button(summary));
    expect(view.container.textContent).toContain('原有教材保留');
    await clickElement(button('并入活教材'));
    expect(button('并入活教材').disabled).toBe(false);
    expect(view.container.querySelector('.m3-banner')).toBeTruthy();
  } finally { await view.unmount(); }
});

it('少于两处时不展示，坏日期、重复和路径穿越不能凑数', async () => {
  const view = await render(items.slice(0, 1));
  try {
    expect(view.container.textContent).not.toContain('已归巢');
    const bad = [...items.slice(0, 1), items[0], row('..', '越界', 2), null, { ...items[1], capturedAt: '坏时间' }];
    const graph = normalizeKnowledgeGraphResponse({ nodes: [{ id: 'c', recentHomedFragments: { items: bad } }] });
    expect(graph.nodes[0]?.recentHomedFragments).toBeUndefined();
  } finally { await view.unmount(); }
});

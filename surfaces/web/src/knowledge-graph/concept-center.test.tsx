// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, pressKey, setInputValue } from '../__tests__/dom-harness';
import * as transport from '../api';
import { MaterialsPage } from '../materials-page';
import { MATERIALS_TABS, readMaterialsTabFromSearch } from '../materials-v2/MaterialsSurface';

const graph = {
  nodes: [
    { id: 'a', title: '速度', discipline: '物理', mastery: { status: 'steady' } },
    {
      id: 'b', title: '动量', discipline: '物理', mastery: { status: 'fragile' },
      counts: { questions: 90, textbooks: 80, notes: 70 },
      questions: [{ id: 'direct', title: '图谱直连题' }, { id: 'p#i2', title: '月考 · 第 2 题', paperId: 'p' }],
      textbooks: [{ id: 'book', title: '碰撞讲义' }],
      sources: [{ id: 'original', title: '关联原件' }, { id: 'note', title: '课堂笔记', factType: 'activity.organizerNote' }],
    },
    { id: 'c', title: '冲量', discipline: '物理' },
    { id: 'd', title: '积分', discipline: '数学', counts: { textbooks: 1 } },
  ],
  edges: [
    { id: 'ab', fromId: 'a', toId: 'b', kind: 'prereq_of' },
    { id: 'bc', fromId: 'b', toId: 'c', kind: 'prereq_of' },
    { id: 'bd', fromId: 'b', toId: 'd', kind: 'contrasts_with' },
    { id: 'db', fromId: 'd', toId: 'b', kind: 'confusable' },
  ],
};
const navigate = vi.fn();
const cite = vi.fn();
const find = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const button = (label: string) => [...document.querySelectorAll('button')].find(b => b.textContent === label)!;
const group = (name: string) => find(`section[aria-label="${name}"]`);
const titles = (name: string) => [...group(name).querySelectorAll('.kg-resource-title')].map(a => a.textContent);
const links = (name: string) => [...group(name).querySelectorAll('a')].map(a => a.getAttribute('href'));

async function render(search = '', desktop = true, mastery?: Record<string, unknown>) {
  history.replaceState(null, '', '/materials' + search);
  vi.spyOn(window, 'matchMedia').mockImplementation(query =>
    Object.assign(new EventTarget(), { matches: desktop, media: query }) as MediaQueryList);
  vi.spyOn(transport, 'workspaceRecordFlow').mockRejectedValue(new Error('暂无记录'));
  vi.spyOn(transport, 'api').mockImplementation(async path => {
    if (path === '/knowledge/graph') {
      return mastery ? { ...graph, nodes: graph.nodes.map(n => n.id === 'a' ? { ...n, mastery } : n) } : graph;
    }
    if (path === '/textbooks?shelf=1') return { pages: [
      { id: 'book', title: '碰撞讲义', conceptIds: ['b'] },
      { id: 'book2', title: '守恒定律', conceptIds: ['b'] },
      { id: 'other', title: '动量同名但未绑定' },
    ] };
    if (path === '/iqdb/questions') return { questions: [
      { id: 'bank', title: '斜面滑块', conceptIds: ['b', 'c'] },
      { id: 'no', title: '动量同名但未绑定' },
      { id: 'revoked', title: '撤回题', conceptIds: ['b'], revoked: true },
    ] };
    if (path === '/review') return [
      { paperId: 'p', questionId: 'i1', sourceRef: { id: 'bank', rev: 1 }, prompt: '错题一' },
      { paperId: 'p', questionId: 'i2', prompt: '错题二' },
      { paperId: 'p', questionId: 'direct', prompt: '错题三' },
      { paperId: 'p', questionId: 'i4', conceptIds: ['b'], prompt: '错题四' },
    ];
    return [];
  });
  return mountComponent(<MaterialsPage onNavigate={navigate} onCaptureMaterial={vi.fn()} onCiteToCompanion={cite}
    materials={[{ id: 'original', title: '实验原卷', text: '' }, { id: 'unlinked', title: '未关联原件', text: '' }]} />);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  history.replaceState(null, '', '/materials');
});

it.each([
  [{ status: 'fading', crammingRisk: true }, true],
  [{ status: 'steady', crammingRisk: false }, false],
  [{ status: 'steady', crammingRisk: 'true' }, false],
  [{ status: 'unknown', crammingRisk: true }, false],
  [{ status: 'fading', beliefState: 'prior_belief', crammingRisk: true }, false],
  [{ status: 'fading', beliefState: 'unknown', crammingRisk: true }, false],
] as const)('MAN-330 图谱掌握详情只为集中练习的实测概念显示中性提示 %j', async (mastery, visible) => {
  const view = await render('?tab=graph&concept=a', true, mastery);
  try {
    expect(find('.kg-detail-title').textContent).toBe('速度');
    expect(view.container.querySelectorAll('[data-cramming-risk]')).toHaveLength(visible ? 1 : 0);
    if (visible) {
      const label = find('.kg-detail-body .kg-actions [data-cramming-risk="true"]');
      expect(label.textContent).toBe('刚集中练完手感热 · 隔 1–2 天再看一次才算真稳');
      expect(label.className).toBe('kg-muted');
    }
  } finally {
    await view.unmount();
  }
});

it('MAN-79 preserves old material links and uses a single concept center', async () => {
  expect(MATERIALS_TABS.map(t => t.id)).toEqual(['graph', 'papers', 'textbooks', 'memorize']);
  for (const search of ['?tab=bundle', '?tab=concepts', '?tab=graph', '?view=bundle', '?view=graph']) {
    expect(readMaterialsTabFromSearch(search)).toBe('graph');
  }
  expect(['papers', 'bank', 'iqdb', 'textbooks', 'originals', 'memorize'].map(tab => readMaterialsTabFromSearch('?tab=' + tab)))
    .toEqual(['papers', 'papers', 'papers', 'textbooks', 'textbooks', 'memorize']);
  const view = await render('?tab=concepts&concept=c');
  try {
    expect(find('[role=tab][aria-selected=true]').textContent).toBe('概念中心');
    expect(find('.kg-detail-title').textContent).toBe('冲量');
    expect(find('.kg-detail-body .kg-actions').textContent).toBe('还没测过做过练习后会在这里更新掌握度');
    expect(button('掌握度记录').getAttribute('aria-expanded')).toBe('false');
    await clickElement(button('掌握度记录'));
    expect(view.container.textContent).toContain('还没有学习记录。');
    expect(group('关联题目').textContent).toContain('斜面滑块');
    expect(find('[aria-label="概念列表"]')).toBeTruthy();
    await clickElement(button('图谱'));
    expect(find('[role=tree]')).toBeTruthy();
    expect(find('.kg-detail-title').textContent).toBe('冲量');
    await clickElement(button('列表'));
    await act(async () => {
      history.replaceState(null, '', '/materials?tab=graph&focus=b');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(find('[role=tree]')).toBeTruthy();
    expect(find('.kg-detail-title').textContent).toBe('动量');
    expect(group('前置基础').textContent).toContain('速度');
    expect(group('进阶延伸').textContent).toContain('冲量');
    expect(group('进阶延伸').textContent).not.toContain('前置');
    expect(group('易混对比').querySelectorAll('button')).toHaveLength(1);
    expect(group('易混对比').textContent).toContain('积分');
    expect(view.container.innerHTML).not.toMatch(/1-hop|引用到透镜|notionBlocks|概念打包/);
    await clickElement(button('更多操作'));
    expect(button('更多操作').getAttribute('aria-expanded')).toBe('true');
    await clickElement(button('问同伴'));
    expect(cite).toHaveBeenCalledWith(expect.objectContaining({ title: '动量' }));
  } finally { await view.unmount(); }
});

it('MAN-79 derives each count, textbook action and every detail link from the same authorized rows', async () => {
  const view = await render();
  try {
    expect(view.container.textContent).not.toMatch(/同名但未绑定|撤回题|未关联原件/);
    expect(group('关联活教材').querySelector('.kg-count')?.textContent).toBe('2');
    expect(links('关联活教材')).toEqual(['/textbooks/page#textbook=book', '/textbooks/page#textbook=book2']);
    const open = find('.kg-actions a');
    expect(open.textContent).toBe('开活教材');
    expect(button('生成活教材')).toBeUndefined();
    await clickElement(open);
    expect(navigate).toHaveBeenCalledWith(links('关联活教材')[0]);
    expect(titles('关联题目')).toEqual(['图谱直连题', '月考 · 第 2 题', '斜面滑块']);
    expect(links('关联题目')).toEqual(['/materials/records/direct', '/papers/p', '/materials/records/bank']);
    expect(titles('原件与笔记')).toEqual(['实验原卷', '课堂笔记']);
    expect(links('原件与笔记')).toEqual(['/materials/saved/original', '/notes?id=note']);
    expect(titles('错题')).toEqual(['错题一', '错题二', '错题三', '错题四']);
    await clickElement(group('易混对比').querySelector('button')!);
    expect(group('关联活教材')).toBeNull();
    expect(button('生成活教材')).toBeTruthy();
    expect(find('.kg-actions').textContent).not.toContain('开活教材');
  } finally { await view.unmount(); }
});

it('MAN-79 keeps a compact toolbar, keyboard switch, filters and full details on mobile', async () => {
  const view = await render('?tab=bundle', false);
  try {
    expect(find('.kg-toolbar').children).toHaveLength(4);
    expect(find('select, input[type=range], [aria-label="掌握状态筛选"]')).toBeNull();
    expect(find('.kg-detail-body')).toBeNull();
    await pressKey(button('列表'), 'ArrowRight');
    expect(find('[role=tree]')).toBeTruthy();
    await clickElement(button('学科'));
    await clickElement(button('物理'));
    expect(find('.kg-tree').textContent).not.toContain('积分');
    await clickElement(button('筛选'));
    expect(find('dialog[open] input[type=range]')).toBeTruthy();
    await clickElement(find('[aria-label="掌握状态筛选"] button:nth-child(2)'));
    await clickElement(button('完成'));
    expect(find('input[type=range]')).toBeNull();
    expect(document.querySelectorAll('[role=treeitem]')).toHaveLength(1);
    await clickElement(button('列表'));
    await setInputValue(find('input[type=search]') as HTMLInputElement, '斜面滑块');
    await clickElement(find('.kg-tree-select'));
    expect(find('aside[role=dialog][data-open=true]')).toBeTruthy();
    expect(links('关联活教材')).toHaveLength(2);
    expect(links('关联题目')).toHaveLength(3);
    expect(links('错题')).toHaveLength(4);
    expect(links('原件与笔记')).toHaveLength(2);
    await clickElement(group('易混对比').querySelector('button')!);
    expect(find('aside h2').textContent).toBe('积分');
    await pressKey(window, 'Escape');
    expect(find('.kg-detail-body')).toBeNull();
  } finally { await view.unmount(); }
});

it('MAN-309 keeps resource navigation and shows only populated groups as the selected concept changes', async () => {
  const view = await render('?tab=concepts&concept=b');
  try {
    expect(find('.kg-study-actions').querySelectorAll('.m3-btn--filled')).toHaveLength(1);
    expect(find('.kg-study-actions').querySelectorAll('.m3-btn--tonal')).toHaveLength(2);
    expect(group('错题').querySelectorAll('[data-mistake]')).toHaveLength(4);
    await clickElement(group('错题').querySelector('a')!);
    expect(navigate).toHaveBeenCalledWith('/papers/p');
    await clickElement(group('进阶延伸').querySelector('button')!);
    expect(document.querySelectorAll('.kg-resource-group')).toHaveLength(2);
    expect(titles('错题')).toEqual(['错题一']);
    expect(group('原件与笔记')).toBeNull();
    expect(titles('关联题目')).toEqual(['斜面滑块']);
    await clickElement(group('前置基础').querySelector('button')!);
    await clickElement(group('易混对比').querySelector('button')!);
    expect(find('.kg-resources')).toBeNull();
    expect(find('.kg-detail-body').textContent).toContain('这个概念暂时还没有关联材料。');
    expect(button('生成活教材')).toBeTruthy();
  } finally { await view.unmount(); }
});

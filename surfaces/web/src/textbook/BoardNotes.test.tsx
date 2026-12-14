// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness';
import { UnifiedCaptureSheet } from '../ui/UnifiedCaptureSheet';
import { BacktraceSlotView } from '../shell/BacktraceSlotView';
import { BoardAnchors, BoardNotes } from './BoardNotes';
import { ReadingTocRail } from './ReadingOrbitRail';
import { TextbookWorkspace } from './TextbookWorkspace';
import { BodyView } from './blocks';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('MAN-109 · 拍照交入不增加原件分类表单', async () => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:class');
  const view = await mountComponent(<UnifiedCaptureSheet embedded defaultPurpose="learning" onNavigate={vi.fn()} />);
  try {
    const camera = view.container.querySelector<HTMLInputElement>('input[capture]')!;
    Object.defineProperty(camera, 'files', { value: [new File(['board'], '课堂.jpg', { type: 'image/jpeg' })] });
    await act(async () => { camera.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(view.container.querySelectorAll('select, [role="combobox"]')).toHaveLength(0);
    expect(view.container.querySelector('button[type="submit"]')?.hasAttribute('disabled')).toBe(false);
  } finally { await view.unmount(); }
});

it.each(['accept', 'reject'])('MAN-109 · 边注轨安静呈现提议，处理 %s 并重读空间锚点', async decision => {
  const link = {
    title: '课堂笔记', materialId: 'photo', targetId: 'page', targetKind: 'chapter', targetTitle: '数列', proposalId: 'p',
    anchors: [{ id: 'board-1-0', page: 1, emphasis: '红笔', summary: '公差' }],
  };
  let links: object[] = [link];
  const actions: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return Response.json(links);
    actions.push(url);
    links = url.endsWith('/accept') ? [{ ...link, edgeId: 'edge', undoToken: 'token' }] : [];
    return Response.json({ status: 'saved' });
  }));
  const view = await mountComponent(<ReadingTocRail pageId="page" items={[]} />);
  const click = async (label: string) => {
    await clickElement([...view.container.querySelectorAll('button')].find(el => el.textContent?.includes(label))!);
    await flushMicrotasks();
  };
  try {
    const rail = view.container.querySelector('aside[aria-label="本章脉络"]')!;
    expect(rail.querySelectorAll('.board-notes')).toHaveLength(1);
    expect([...rail.querySelectorAll('button')].some(b => /^(A[-+]?|窄栏)$/.test(b.textContent))).toBe(false);
    expect(view.container.querySelector('dialog')).toBeNull();
    await click(decision === 'accept' ? '采纳' : '忽略');
    expect(actions).toEqual(['/api/proposals/p/' + decision]);
    expect(view.container.textContent).not.toContain('待确认');
    if (decision === 'reject') return;
    expect(view.container.querySelector('a')?.getAttribute('href')).toBe('/materials/saved/photo');
    await click('红笔');
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe('/api/papers/blind-drop/photo/diagram/board-1-0');
    const trace = await mountComponent(<BacktraceSlotView payload={{ title: '数列', conceptId: 'page' }}
      onNavigate={vi.fn()} onAskCompanion={vi.fn()} />);
    expect(trace.container.textContent).toContain('公差');
    await trace.unmount();
    const material = await mountComponent(<BoardNotes id="photo" mode="material" />);
    expect(material.container.querySelector('a')?.getAttribute('href')).toBe('/textbooks/page#textbook=page');
    await material.unmount();
    await click('撤销关联');
    expect(actions.at(-1)).toBe('/api/workspace/relations/edge/undo');
    expect(view.container.querySelector('img')).toBeNull();
  } finally { await view.unmount(); }
});

it('MAN-109 · 空列表持续轮询新提议，且概念中心保留章节目标的待确认提议', async () => {
  vi.useFakeTimers();
  const proposal = {
    title: '课堂板书', materialId: 'photo', targetId: 'page', targetKind: 'chapter', targetTitle: '数列', proposalId: 'p2',
    anchors: [{ id: 'board-1-0', page: 1, summary: '边界条件' }],
  };
  let items: object[] = [];
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(items)));
  const rail = await mountComponent(<BoardNotes id="page" mode="rail" />);
  try {
    expect(rail.container.textContent).toBe('');
    items = [proposal];
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    await flushMicrotasks();
    expect(rail.container.textContent).toContain('待确认');
    const concept = await mountComponent(<BoardNotes id="concept-1" mode="concept" />);
    try {
      expect(concept.container.textContent).toContain('待确认');
      expect(concept.container.textContent).toContain('数列');
    } finally { await concept.unmount(); }
  } finally {
    await rail.unmount();
    vi.useRealTimers();
  }
});

it('MAN-356 · 章节工具切换实际阅读字号与栏宽，Escape 关闭并回焦', async ({ onTestFinished }) => {
  const page = { id: 'page', kind: 'textbook', title: '数列', rev: 1, blocks: [], preExamCalmShield: true };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(page)));
  const { container, unmount } = await mountComponent(<TextbookWorkspace pages={[page]} />);
  onTestFinished(unmount);
  const main = container.querySelector('main')!;
  const more = container.querySelector('.tb-topbar button[aria-label="更多章节工具"]')!;
  await clickElement(more);
  const control = (label: string) => container.querySelector(`.tb-topbar .tb-menu button[aria-label="${label}"]`)!;
  for (const [label, size] of [['放大字号', 'lg'], ['缩小字号', 'sm'], ['标准字号', 'md']] as const) {
    await clickElement(control(label));
    expect([main.dataset.fontSize, control(label).getAttribute('aria-pressed')]).toEqual([size, 'true']);
  }
  for (const narrow of [true, false]) {
    await clickElement(control('切换窄栏阅读'));
    expect(main.hasAttribute('data-narrow')).toBe(narrow);
    expect(control('切换窄栏阅读').getAttribute('aria-pressed')).toBe(String(narrow));
  }
  await act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
  expect(more.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(more);
});

it('MAN-347 · 板书锚点渲染两种行内公式，展开图片保留原始摘要', async ({ onTestFinished }) => {
  const summary = '动量守恒 \\\\(m\\\\cdot v0=(m+m)\\\\cdot v_{\\\\text{共}}\\\\)，总热量 $Q_{\\text{总}}=\\frac12 m v_0^2$';
  const anchors = [{ id: 'board-1', page: 1, emphasis: '公式', summary }];
  const view = await mountComponent(<BoardAnchors materialId="photo" anchors={anchors} />);
  onTestFinished(view.unmount);
  const button = view.container.querySelector('button')!;
  expect(button.querySelector('p')).toBeNull();
  expect(button.querySelectorAll('.katex')).toHaveLength(2);
  expect(button.textContent).not.toMatch(/\\[()]|\$/);
  await clickElement(button);
  expect(view.container.querySelector('img')?.alt).toBe(summary);
});

it('易错提醒先给出判断，再逐行呈现触发条件、误区和判据', async ({ onTestFinished }) => {
  const rows = [
    ['触发', '反转磁场和电流', 'trigger'],
    ['误区', '电流反向，力也反向', 'misconception'],
    ['原因', '磁场同时反向', 'reason'],
    ['判据', '比较两个因子的符号', 'criterion'],
    ['核对', '磁场为零时力为零', 'criterion'],
  ];
  const text = [
    '> [!pitfall] 安培力的方向',
    '> 安培力仍向左。',
    ...rows.map(([label, value]) => `> ${label}：${value}`),
  ].join('\n');
  const view = await mountComponent(<BodyView body={{ kind: 'text', text }} />);
  onTestFinished(view.unmount);
  const alert = view.container.querySelector('.tb-callout--pitfall')!;
  const list = alert.querySelector('dl')!;
  expect(alert.textContent.split(list.textContent)[0]).toContain('安培力仍向左。');
  expect([...list.children].map(row => [
    row.getAttribute('data-role'),
    row.querySelector('dt')?.textContent,
    row.querySelector('dd')?.textContent,
  ])).toEqual(rows.map(([label, value, role]) => [role, label, value]));
});

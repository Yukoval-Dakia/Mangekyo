// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness';
import { UnifiedCaptureSheet } from '../ui/UnifiedCaptureSheet';
import { BacktraceSlotView } from '../shell/BacktraceSlotView';
import { BoardNotes } from './BoardNotes';
import { ReadingTocRail } from './ReadingOrbitRail';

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
  const view = await mountComponent(<ReadingTocRail pageId="page" items={[]} fontSize="md" narrow={false}
    onFontSize={vi.fn()} onNarrowChange={vi.fn()} />);
  const click = async (label: string) => {
    await clickElement([...view.container.querySelectorAll('button')].find(el => el.textContent?.includes(label))!);
    await flushMicrotasks();
  };
  try {
    expect(view.container.querySelectorAll('.ro-rail .board-notes')).toHaveLength(1);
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

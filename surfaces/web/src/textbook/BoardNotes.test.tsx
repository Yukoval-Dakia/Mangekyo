// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, scoped } from '../__tests__/dom-harness';
import { UnifiedCaptureSheet } from '../ui/UnifiedCaptureSheet';
import { BacktraceSlotView } from '../shell/BacktraceSlotView';
import { BoardNotes } from './BoardNotes';
import { ReadingTocRail } from './ReadingOrbitRail';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('MAN-109 · 拍照选择原件后可直接提交', async () => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:class');
  await using view = scoped(await mountComponent(<UnifiedCaptureSheet embedded defaultPurpose="learning" onNavigate={vi.fn()} />));
  const camera = view.container.querySelector<HTMLInputElement>('input[capture]')!;
  Object.defineProperty(camera, 'files', { value: [new File(['board'], '课堂.jpg', { type: 'image/jpeg' })] });
  await act(async () => { camera.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(view.container.querySelector('button[type="submit"]')?.hasAttribute('disabled')).toBe(false);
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
  await using view = scoped(await mountComponent(<ReadingTocRail pageId="page" items={[]} />));
  const click = async (label: string) => {
    await clickElement([...view.container.querySelectorAll('button')].find(el => el.textContent?.includes(label))!);
    await flushMicrotasks();
  };
  const rail = view.container.querySelector('aside[aria-label="本章脉络"]')!;
  expect([rail.querySelectorAll('.board-notes').length, view.container.querySelector('dialog')]).toEqual([1, null]);
  await click(decision === 'accept' ? '采纳' : '忽略');
  expect(actions).toEqual(['/api/proposals/p/' + decision]);
  expect(view.container.textContent).not.toContain('待确认');
  if (decision === 'reject') return;
  expect(view.container.querySelector('a')?.getAttribute('href')).toBe('/materials/saved/photo');
  await click('红笔');
  expect(view.container.querySelector('img')?.getAttribute('src')).toBe('/api/papers/blind-drop/photo/diagram/board-1-0');
  await using trace = scoped(await mountComponent(<BacktraceSlotView payload={{ title: '数列', conceptId: 'page' }}
    onNavigate={vi.fn()} onAskCompanion={vi.fn()} />));
  expect(trace.container.textContent).toContain('公差');
  await using material = scoped(await mountComponent(<BoardNotes id="photo" mode="material" />));
  expect(material.container.querySelector('a')?.getAttribute('href')).toBe('/textbooks/page#textbook=page');
  await click('撤销关联');
  expect([actions.at(-1), view.container.querySelector('img')]).toEqual(['/api/workspace/relations/edge/undo', null]);
});

it('MAN-109 · 空列表持续轮询新提议，且概念中心保留章节目标的待确认提议', async () => {
  vi.useFakeTimers();
  const proposal = { title: '课堂板书', materialId: 'photo', targetId: 'page', targetKind: 'chapter',
    targetTitle: '数列', proposalId: 'p2', anchors: [{ id: 'board-1-0', page: 1, summary: '边界条件' }] };
  let items: object[] = [];
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(items)));
  try {
    await using rail = scoped(await mountComponent(<BoardNotes id="page" mode="rail" />));
    expect(rail.container.textContent).toBe('');
    items = [proposal];
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    await flushMicrotasks();
    expect(rail.container.textContent).toContain('待确认');
    await using concept = scoped(await mountComponent(<BoardNotes id="concept-1" mode="concept" />));
    for (const part of ['待确认', '数列']) expect(concept.container.textContent).toContain(part);
  } finally {
    vi.useRealTimers();
  }
});

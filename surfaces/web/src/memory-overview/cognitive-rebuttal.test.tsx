// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness';
import { dismissUndoToast, UndoToastHost } from '../ui/UndoToast';
import { MemoryOverviewPanel } from './MemoryOverviewPanel';

it('撤回认知反驳时使用本次回执，并重新读取学情', async () => {
  const conceptId = '01J00000000000000000000001';
  const rebuttalId = '01J00000000000000000000002';
  const undoToken = '01J00000000000000000000003';
  let rebutted = false;
  const readOverview = vi.fn(() => ({
    memoryNetwork: {
      threads: [{ conceptId, title: '链式求导', status: rebutted ? 'fragile' : 'steady' }],
    },
  }));
  const request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (new URL(path, 'http://local').pathname === '/api/memory/overview') return Response.json(readOverview());
    if (path === '/api/memory/rebuttals') {
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toMatchObject({ conceptId, kind: 'lucky_guess' });
      rebutted = true;
      return Response.json({ status: 'recorded', ref: { id: rebuttalId, rev: 1 }, undo_token: undoToken });
    }
    if (path === `/api/memory/rebuttals/${rebuttalId}/undo`) {
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ undo_token: undoToken });
      rebutted = false;
      return Response.json({ status: 'undone' });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', request);
  const view = await mountComponent(<><MemoryOverviewPanel initialComparisons={null} /><UndoToastHost /></>);
  const button = (label: string) => {
    const found = [...view.container.querySelectorAll('button')].find(el => el.textContent === label);
    if (!found) throw new Error(`找不到按钮 ${label}`);
    return found;
  };
  const thread = () => view.container.querySelector(`#mn-node-${conceptId}`);
  try {
    expect(thread()?.classList.contains('is-steady')).toBe(true);
    await clickElement(button('这题我是蒙的，请下调'));
    expect(thread()?.classList.contains('is-fragile')).toBe(true);
    expect(button('撤回').disabled).toBe(false);
    await clickElement(button('撤回'));
    expect(readOverview).toHaveBeenCalledTimes(3);
    expect(thread()?.classList.contains('is-steady')).toBe(true);
    expect(view.container.textContent).toContain('已撤回刚才的操作');
  } finally {
    await view.unmount();
    dismissUndoToast();
    vi.unstubAllGlobals();
  }
});

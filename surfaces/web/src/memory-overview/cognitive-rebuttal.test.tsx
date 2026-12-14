// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness';
import { dismissUndoToast, UndoToastHost } from '../ui/UndoToast';
import { MemoryOverviewPanel } from './MemoryOverviewPanel';

it.each([
  { card: '合成错因', synthetic: true, label: '我其实会了', kind: 'feel_solid_verify' },
  { card: '纯概念', synthetic: false, label: '我其实会了', kind: 'feel_solid_verify' },
  { card: '独立作答', synthetic: false, label: '这题我是蒙的，请下调', kind: 'lucky_guess' },
])('$card 的「$label」按本次回执撤回，暂缓可一键恢复', async ({ synthetic, label, kind }) => {
  const conceptId = '01J00000000000000000000001';
  const rebuttalId = '01J00000000000000000000002';
  const undoToken = '01J00000000000000000000003';
  const attemptId = '01J00000000000000000000004';
  const holdTargetId = synthetic ? attemptId : conceptId;
  const misconceptions = synthetic ? [{ id: `error:${attemptId}:q1`, summary: '条件遗漏' }] : [];
  let held = false;
  let rebutted = false;
  const readOverview = vi.fn(() => ({
    memoryNetwork: {
      threads: [{ conceptId, misconceptions, holdTargetId, held, title: '链式求导', status: rebutted ? 'fragile' : 'steady' }],
    },
  }));
  const request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (new URL(path, 'http://local').pathname === '/api/memory/overview') return Response.json(readOverview());
    if (path === `/api/memory/claims/${holdTargetId}`) {
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toMatchObject({ action: held ? 'unhold' : 'hold' });
      held = !held;
      return Response.json({ status: held ? 'held' : 'unheld' });
    }
    if (path === '/api/memory/rebuttals') {
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toMatchObject({ conceptId, kind });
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
    await clickElement(button(label));
    expect(thread()?.classList.contains('is-fragile')).toBe(true);
    expect(button('撤回').disabled).toBe(false);
    await clickElement(button('撤回'));
    expect(readOverview).toHaveBeenCalledTimes(3);
    expect(thread()?.classList.contains('is-steady')).toBe(true);
    expect(view.container.textContent).toContain('已撤回刚才的操作');
    await clickElement(button('先别算这块'));
    expect(button('恢复计入').getAttribute('aria-pressed')).toBe('true');
    await clickElement(button('撤回'));
    expect(button('先别算这块').getAttribute('aria-pressed')).toBe('false');
    expect(readOverview).toHaveBeenCalledTimes(5);
    const writes = request.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => String(url));
    expect(writes).toEqual([
      '/api/memory/rebuttals', `/api/memory/rebuttals/${rebuttalId}/undo`,
      `/api/memory/claims/${holdTargetId}`, `/api/memory/claims/${holdTargetId}`,
    ]);
  } finally {
    await view.unmount();
    dismissUndoToast();
    vi.unstubAllGlobals();
  }
});

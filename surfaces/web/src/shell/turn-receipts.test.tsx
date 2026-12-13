// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import { guardedPath } from '../deletion-watermark.ts';
import { CompanionWriteReceipt } from './turn-receipts.tsx';

const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const undo_token = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const path = '/workspace/questions/' + id + '/undo';
const draft = { id, rev: 1, title: '速度题', question: { status: 'saved' as const, undo_token } };
afterEach(() => vi.restoreAllMocks());

it.each([
  [1, 'withdrawn', 1, '题目已撤回'],
  [3, 'reverted', 4, '已恢复先前内容'],
] as const)('只在确认后提交第 %i 版撤回，并核对题面版本', async (rev, status, resultRev, message) => {
  const send = vi.spyOn(transport, 'api').mockResolvedValue({ status, ref: { id, rev: resultRev } });
  const view = await mountComponent(<CompanionWriteReceipt item={{ ...draft, rev }} />);
  const click = (label: string) => clickElement([...view.container.querySelectorAll('button')].find(b => b.textContent === label)!);
  try {
    expect(guardedPath(path)).toBe(true);
    expect(view.container.querySelector('a')?.textContent).toBe(draft.title);
    await click('撤回题目');
    await click('取消');
    await click('撤回题目');
    expect(send).not.toHaveBeenCalled();
    await click('确认撤回');
    expect(send).toHaveBeenCalledExactlyOnceWith(path, {
      method: 'POST', body: { expectedRev: rev, confirmed: true, undo_token, requestId: expect.any(String) },
    });
    expect(view.container.textContent).toContain(message);
    expect(view.container.querySelector('button')).toBeNull();
  } finally { await view.unmount(); }
});

it('撤回回执题号不符时不报成功，仍可重试', async () => {
  vi.spyOn(transport, 'api').mockResolvedValue({ status: 'withdrawn', ref: { id: undo_token, rev: 1 } });
  const view = await mountComponent(<CompanionWriteReceipt item={draft} />);
  try {
    await clickElement(view.container.querySelector('button')!);
    await clickElement(view.container.querySelector('button:last-of-type')!);
    expect(view.container.querySelector('[role=alert]')?.textContent).toContain('再试一次');
    expect(view.container.querySelector('button')?.textContent).toBe('撤回题目');
  } finally { await view.unmount(); }
});

it('失效、已变更、已撤回和仅提议的回执都不显示撤回按钮', async () => {
  const view = await mountComponent(<CompanionWriteReceipt item={draft} />);
  try {
    for (const [question, text] of [
      [{ status: 'saved', undo_token: '' }, '已超过可撤回时间'],
      [{ status: 'missing' }, '已超过可撤回时间'],
      [{ status: 'changed' }, '已变更'],
      [{ status: 'withdrawn' }, '已撤回'],
      [{ status: 'reverted' }, '已恢复先前内容'],
      [{ status: 'proposed', proposalId: id }, draft.title],
    ] as const) {
      await view.rerender(<CompanionWriteReceipt item={{ ...draft, question }} />);
      expect(view.container.textContent).toContain(text);
      expect(view.container.querySelector('button')).toBeNull();
    }
  } finally { await view.unmount(); }
});

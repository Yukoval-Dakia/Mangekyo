// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness.ts';
import { latestKey } from '../deletion-watermark';
import { EmbeddedDialogContext } from '../ui/DialogHost.tsx';
import { captureReadingReturn, ReferenceWorkslot, type ReadingAidRequest } from './ReferenceWorkslot.tsx';

const address = { sourceId: '01ARZ3NDEKTSV4RRFFQ69G5FAW', rev: 1, blockId: 'b' };
const echo = { ref: 'ambient1.a', ageDays: 21, relationLabel: '构成边界反例', excerpt: '反例：折返时位移为零。' };
const second = { ref: 'ambient1.b', ageDays: 90, relationLabel: '你 3 个月前的类比', excerpt: '类比：像水流一样。' };
const old = {
  ref: 'mkref1.old', rev: 1, latestRev: 1, title: '位移', href: '/textbooks/page#textbook=old&block=b', quote: '旧页的原句',
};
const empty = { comparison: null, prerequisites: [], ambientBacklinks: [] };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function render(respond: (params: URLSearchParams) => unknown, mode: ReadingAidRequest['mode'] = 'comparison') {
  const calls: URLSearchParams[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    const params = new URL(input, location.href).searchParams;
    calls.push(params);
    return Response.json(respond(params));
  });
  const main = document.createElement('main');
  main.dataset.readingSource = address.sourceId;
  main.dataset.pageRev = '1';
  const block = document.createElement('div');
  block.id = 'tb-b';
  const trigger = document.createElement('button');
  trigger.id = 'reading-trigger';
  block.append(trigger);
  main.append(block);
  document.body.append(main);
  vi.spyOn(block, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList);
  let y = 110;
  vi.spyOn(block, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, y));
  const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => { y = 110; });
  const anchor = captureReadingReturn(address, trigger)!;
  const readingAid = { address, anchor, mode, refs: mode === 'comparison' ? ['first', 'second'] : [echo.ref] };
  const onClose = vi.fn();
  const onNavigateOriginal = vi.fn();
  const onReturnNavigate = vi.fn();
  const view = await mountComponent(
    <EmbeddedDialogContext.Provider value>
      <ReferenceWorkslot open request={{ readingAid }} onClose={onClose} onNavigate={vi.fn()}
        onNavigateOriginal={onNavigateOriginal} onReturnNavigate={onReturnNavigate} />
    </EmbeddedDialogContext.Provider>,
  );
  cleanups.push(view.unmount);
  await flushMicrotasks();
  const checkReturn = async (back: () => void) => {
    trigger.blur();
    y = 192;
    const top = window.scrollY + 82;
    scroll.mockClear();
    await act(async () => {
      back();
      await new Promise(resolve => requestAnimationFrame(resolve));
    });
    expect(scroll).toHaveBeenCalledWith({ top, behavior: 'instant' });
    expect(document.activeElement).toBe(trigger);
    expect(onClose).toHaveBeenCalled();
    expect(onReturnNavigate).not.toHaveBeenCalled();
  };
  return { calls, onNavigateOriginal, checkReturn };
}

const button = (label: string) => [...document.querySelectorAll('button')].find(item => item.textContent === label)!;
const echoes = () => document.querySelectorAll('section[aria-label="历史回响"] article');

it('无命中或只有近期、不完整的依据时不出现历史回响', async () => {
  await render(() => ({
    ...empty, ambientBacklinks: [{ ...echo, ageDays: 20 }, { ...echo, excerpt: '' }, { ...echo, relationLabel: '' }],
  }));
  expect(document.body.textContent).not.toContain('历史回响');
  expect(echoes()).toHaveLength(0);
});

it('对读底部最多展示两条原注，点击按固定引用复验，预览和原件均能恢复原行及焦点', async () => {
  const { calls, checkReturn, onNavigateOriginal } = await render(params => params.get('mode') === 'ambient'
    ? { ...empty, ambientBacklinks: [echo], ambientPassage: old }
    : {
      ...empty, ambientBacklinks: [echo, second, { ...echo, ref: 'third', excerpt: '不显示第三条' }],
      comparison: {
        kind: 'scope_difference', conditions: ['甲', '乙'], action: '核对条件',
        passages: ['first', 'second'].map(ref => ({ ...old, ref, quote: '当前对读' })),
      },
    });
  expect(echoes()).toHaveLength(2);
  expect(document.body.textContent).toContain('核对条件');
  expect(document.body.textContent).not.toContain('不显示第三条');
  expect(document.body.textContent).not.toContain(old.quote);
  for (const item of [echo, second]) {
    expect(document.body.textContent).toContain(item.relationLabel);
    expect(document.body.textContent).toContain(item.excerpt);
  }
  await clickElement(button('预览当时那段'));
  await flushMicrotasks();
  expect(Object.fromEntries(calls.at(-1)!)).toEqual({ ...address, rev: '1', mode: 'ambient', ref: echo.ref });
  expect(document.body.textContent).toContain(old.quote);
  expect(document.body.textContent).not.toContain(second.excerpt);
  await clickElement(button('打开原件 ↗'));
  expect(onNavigateOriginal).toHaveBeenCalledWith(old.href, expect.any(Function));
  await checkReturn(onNavigateOriginal.mock.calls[0]![1]);
  await checkReturn(() => button('回到原句').click());
});

it('直接从阅读块打开也必须实时复核，删除通知到达后清空预览和原注', async () => {
  let revoked = false;
  const { calls } = await render(() => revoked ? empty : { ...empty, ambientBacklinks: [echo], ambientPassage: old }, 'ambient');
  expect(calls[0]?.get('ref')).toBe(echo.ref);
  expect(document.body.textContent).toContain(old.quote);
  revoked = true;
  await act(async () => { window.dispatchEvent(new Event(latestKey)); });
  await flushMicrotasks();
  expect(echoes()).toHaveLength(0);
  expect(document.body.textContent).not.toContain(old.quote);
  expect(document.body.textContent).not.toContain(echo.excerpt);
  expect(button('打开原件 ↗')).toBeUndefined();
});

it('点击后若已撤权，不能回退至列表摘要或其他原注', async () => {
  await render(params => params.get('mode') === 'ambient' ? empty : { ...empty, ambientBacklinks: [echo] });
  await clickElement(button('预览当时那段'));
  await flushMicrotasks();
  expect(echoes()).toHaveLength(0);
  expect(document.body.textContent).not.toContain(echo.excerpt);
  expect(document.body.textContent).toContain('当前不可用');
});

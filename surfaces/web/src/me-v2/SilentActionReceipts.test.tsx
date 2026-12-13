// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness.ts';
import { latestKey } from '../deletion-watermark';
import { CARE_PAUSE_CHANGED_EVENT, RESEARCH_SETTINGS_CHANGED_EVENT } from '../research';
import { SilentActionReceipts } from './SilentActionReceipts.tsx';

const what = '从一份交入的原件提取了文字。';
const basis = '依据你保存的「导数练习」。';
const impact = '下次打开这份材料时，可以读到提取出的文字。';
const receipts = Array.from({ length: 6 }, (_, index) => ({ id: String(index), what, basis, impact }));
const data = { totalCount: 6, receipts, paused: false, carePaused: false, researchDisabled: false, lastSilentDaysAgo: 2 as number | null };
const get = (overrides: Partial<typeof data> = {}) => {
  const fetcher = vi.fn(async (_input: RequestInfo | URL) => new Response(JSON.stringify({ ...data, ...overrides }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  }));
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
};

describe('MAN-168 静默回执折叠区', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('挂载读取一次，折叠时只有标题与数量，展开最多五条且每条只有三行', async () => {
    const fetcher = get();
    const interval = vi.spyOn(window, 'setInterval');
    const view = await mountComponent(<SilentActionReceipts />);
    await flushMicrotasks(8);
    const trigger = view.container.querySelector('button')!;
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.textContent).toContain('教研团这周静默做了什么');
    expect(trigger.textContent).toContain('6 项');
    expect(view.container.querySelectorAll('li, [role="dialog"], [aria-label="未读更新"], .m3-badge')).toHaveLength(0);
    await clickElement(trigger);
    const entries = [...view.container.querySelectorAll('li')];
    expect(entries).toHaveLength(5);
    for (const entry of entries) {
      expect([...entry.querySelector('.overnight-digest-copy')!.children].map(line => line.textContent)).toEqual([what, basis, impact]);
    }
    expect(view.container.querySelectorAll('button')).toHaveLength(1);
    expect(view.container.querySelectorAll('form, input, a')).toHaveLength(0);
    expect(view.container.textContent).not.toMatch(/撤回|撤销|还原/);
    window.dispatchEvent(new Event('focus'));
    await flushMicrotasks(8);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0]?.[0])).toContain('/api/research/silent-receipts');
    expect(interval).not.toHaveBeenCalled();
    await view.unmount();
  });

  it('显示暂停时间，并用当前页面的开关结果更新标题', async () => {
    const fetcher = get({ paused: true, carePaused: true });
    const view = await mountComponent(<SilentActionReceipts />);
    await flushMicrotasks(8);
    expect(view.container.textContent).toContain('已暂停 · 上次静默整理：2 天前');
    expect(view.container.textContent).not.toContain('6 项');
    window.dispatchEvent(new CustomEvent(CARE_PAUSE_CHANGED_EVENT, { detail: false }));
    await flushMicrotasks();
    expect(view.container.textContent).toContain('教研团这周静默做了什么');
    window.dispatchEvent(new CustomEvent(RESEARCH_SETTINGS_CHANGED_EVENT, { detail: false }));
    await flushMicrotasks();
    expect(view.container.textContent).toContain('已暂停 · 上次静默整理：2 天前');
    expect(fetcher).toHaveBeenCalledTimes(1);
    await view.unmount();
  });

  it('没有历史回执时显示暂停空态', async () => {
    get({ paused: true, researchDisabled: true, lastSilentDaysAgo: null, receipts: [], totalCount: 0 });
    const view = await mountComponent(<SilentActionReceipts />);
    await flushMicrotasks(8);
    expect(view.container.textContent).toContain('已暂停 · 暂无静默整理记录');
    await view.unmount();
  });

  it('撤权或删除水位变化时清除旧缓存并重新核验回执', async () => {
    const fetcher = vi.fn<(_input: RequestInfo | URL) => Promise<Response>>()
      .mockResolvedValueOnce(new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...data, totalCount: 0, receipts: [] }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      }));
    vi.stubGlobal('fetch', fetcher);
    const view = await mountComponent(<SilentActionReceipts />);
    await flushMicrotasks(8);
    await clickElement(view.container.querySelector('button')!);
    expect(view.container.textContent).toContain(basis);
    window.dispatchEvent(new Event(latestKey));
    await flushMicrotasks(8);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(view.container.textContent).not.toContain(basis);
    expect(view.container.textContent).toContain('0 项');
    await view.unmount();
  });
});

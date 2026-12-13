// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness.ts';
import { cloudAudioPlayer } from '../shared/cloud-tts.ts';
import { dismissUndoToast, UndoToastHost } from '../ui/UndoToast.tsx';
import { TextbookWorkspace } from './TextbookWorkspace.tsx';

const pageId = 'tb-1';
const pages = [{ id: pageId, title: '动量守恒' }];
const bodies = ['完整推导一', '完整推导二', '有摩擦的情形', '人船模型'];
const summaries = ['<span data-sym="p">总动量</span>不变', '动能不增', '', '质心不动'];
const mount = () => mountComponent(<><TextbookWorkspace pages={pages} /><UndoToastHost /></>);
const find = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const action = (block: string) => find('#tb-' + block + ' .tb-dogear');

function stubBook() {
  let rev = 0;
  let pinned = '';
  const writes: { url: string; body: Record<string, unknown> }[] = [];
  const page = () => ({
    ...pages[0], kind: 'textbook', rev: 3, purpose: ['storage', 'teaching'], linkedConcepts: [],
    blocks: bodies.map((text, index) => ({ id: 'b' + index, parentId: null, body: { kind: 'text', text } })),
    dogEaredMap: pinned ? { [pinned]: { id: 'preference', rev } } : {},
    elastic: {
      recommendedZoom: 1, autoThinSummary: pinned ? '收薄了 2 段' : '收薄了 3 段',
      blocks: summaries.map((line, index) => ({
        blockId: 'b' + index, parentId: null, outlineIndex: index, layer: 'skill_scaffold',
        dogEared: pinned === 'b' + index, depth: line && pinned !== 'b' + index ? 'collapsed' : 'expanded',
        inlineMeta: index === 1 ? {
          faultInhibitionAnchor: { trigger: '碰撞前后', trap: '漏看外力冲量', check: '先画系统边界' },
        } : {},
        collapsedInvariantLine: line, rethickenedByClock: false,
        personalSediments: index ? [] : [{ kind: 'mistake', text: '漏掉外力', sourceLabel: '错因', date: '12 月 9 日' }],
      })),
    },
  });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      writes.push({ url, body });
      if (body.action === 'retract') {
        if (body.expectedRev !== rev) return Response.json({ error: '版本已变更' }, { status: 409 });
        pinned = '';
      } else {
        pinned = body.scope.subject;
      }
      rev += 1;
      return Response.json({ ref: { id: 'preference', rev }, undo_token: 'undo-' + rev });
    }
    if (url.includes('/proposals')) return Response.json({ proposals: [] });
    if (url.includes('/api/textbooks/' + pageId)) return Response.json(page());
    return Response.json({});
  }));
  return writes;
}

beforeEach(() => { window.location.hash = ''; });
afterEach(() => {
  dismissUndoToast();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('仅归束连续收薄段，保留单段、个人真迹与原位书签，全部展开可绕过书签', async () => {
  const writes = stubBook();
  const view = await mount();
  const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
  const bar = find('.tb-bundle-bar');
  expect(view.container.querySelectorAll('.tb-bundle-bar')).toHaveLength(1);
  expect(bar.textContent).toContain('已稳固的 2 段');
  expect(bar.textContent).toContain('总动量不变、动能不增');
  expect(find('article#tb-b0')).toBeNull();
  expect(find('.tb-bundle .tb-sediments').textContent).toContain('漏掉外力');
  expect(find('.tb-bundle .tb-elastic-anchor').textContent).toContain('先画系统边界');
  expect(find('#tb-b3 .tb-elastic-collapsed').textContent).toContain('质心不动');
  expect(action('b2')).toBeNull();
  await clickElement(bar);
  expect(find('.tb-bundle-bar')).toBe(bar);
  expect(bar.getAttribute('aria-expanded')).toBe('true');
  expect(find('#tb-b0').textContent).toContain('完整推导一');
  expect(find('#tb-b0 .tb-sediments').textContent).toContain('漏掉外力');
  expect(view.container.querySelectorAll('.tb-sediments')).toHaveLength(1);
  expect(view.container.querySelectorAll('.tb-elastic-anchor')).toHaveLength(1);
  expect(find('#tb-b1').textContent).toContain('完整推导二');
  expect(scroll).not.toHaveBeenCalled();
  await clickElement(bar);
  expect(find('article#tb-b1')).toBeNull();
  await clickElement(find('.tb-autothin button'));
  expect(find('.tb-bundle-bar')).toBeNull();
  expect(find('#tb-b0').textContent).toContain('完整推导一');
  expect(writes).toEqual([]);
  await view.unmount();
});

it('大纲可打开书签内的段落，固定历史版本不出现折角写入动作', async () => {
  const writes = stubBook();
  window.location.hash = '#textbook=' + pageId + '&rev=3';
  const view = await mount();
  await clickElement(find('.ro-toc-list a[href="#tb-b1"]'));
  const target = find('article#tb-b1');
  expect(target.textContent).toContain('完整推导二');
  expect(document.activeElement).toBe(target);
  expect(find('.tb-dogear')).toBeNull();
  expect(writes).toEqual([]);
  await view.unmount();
});

it('书签内折角防连点，凭据撤回后重新归束，不写作答或掌握度', async () => {
  const writes = stubBook();
  const view = await mount();
  await clickElement(find('.tb-bundle-bar'));
  const pin = action('b0');
  expect(pin.textContent).toBe('折角留展');
  await act(async () => {
    pin.click();
    pin.click();
  });
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    url: '/api/memory/preferences',
    body: { teach: false, research: false, scope: { activity: 'textbook-dog-ear', context: pageId, subject: 'b0' } },
  });
  expect(action('b0').textContent).toBe('已折角 · 抚平');
  expect(find('.tb-autothin').textContent).toContain('收薄了 2 段');
  await clickElement(find('.m3-toast-undo'));
  expect(writes).toHaveLength(2);
  expect(writes[1]).toMatchObject({
    url: '/api/memory/preferences/preference', body: { action: 'retract', expectedRev: 1, undo_token: 'undo-1' },
  });
  expect(find('#tb-b0 .tb-elastic-collapsed')).toBeTruthy();
  expect(find('#tb-b1').textContent).toContain('完整推导二');
  await clickElement(find('#tb-b1 .tb-elastic-fold'));
  expect(find('.tb-bundle-bar').getAttribute('aria-expanded')).toBe('false');
  await view.unmount();
});

it('单段折角跨重开留展，抚平回落，撤回抚平后按新版本再次抚平', async () => {
  const writes = stubBook();
  const view = await mount();
  expect(action('b3')).toBeNull();
  await clickElement(find('#tb-b3 .tb-elastic-collapsed button'));
  await clickElement(action('b3'));
  expect(action('b3').getAttribute('aria-pressed')).toBe('true');
  await view.unmount();
  const reopened = await mount();
  expect(find('#tb-b3').textContent).toContain('人船模型');
  await clickElement(action('b3'));
  expect(find('#tb-b3 .tb-elastic-collapsed')).toBeTruthy();
  await clickElement(find('.m3-toast-undo'));
  await clickElement(action('b3'));
  expect(writes.map(item => item.body.expectedRev)).toEqual([undefined, 1, undefined, 3]);
  expect(find('#tb-b3 .tb-elastic-collapsed')).toBeTruthy();
  await reopened.unmount();
});

it('有序列表中归束连续稳固步骤时保留原始步骤编号与后续兄妹编号', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/proposals')) return Response.json({ proposals: [] });
    if (url.includes('/api/textbooks/' + pageId)) {
      return Response.json({
        ...pages[0], kind: 'textbook', rev: 3, purpose: ['storage', 'teaching'], linkedConcepts: [],
        dogEaredMap: {},
        blocks: [
          { id: 'list', parentId: null, body: { kind: 'list', order: 'number' } },
          { id: 's1', parentId: 'list', body: { kind: 'text', text: '第一步列方程' } },
          { id: 's2', parentId: 'list', body: { kind: 'text', text: '第二步消元' } },
          { id: 's3', parentId: 'list', body: { kind: 'text', text: '第三步代入' } },
          { id: 's4', parentId: 'list', body: { kind: 'text', text: '第四步检验边界' } },
        ],
        elastic: {
          recommendedZoom: 1, autoThinSummary: '收薄了 2 段',
          blocks: [
            { blockId: 'list', parentId: null, outlineIndex: 0, layer: 'skill_scaffold', depth: 'expanded', inlineMeta: {},
              rethickenedByClock: false, personalSediments: [] },
            { blockId: 's1', parentId: 'list', outlineIndex: 1, layer: 'skill_scaffold', depth: 'expanded', inlineMeta: {},
              rethickenedByClock: false, personalSediments: [] },
            { blockId: 's2', parentId: 'list', outlineIndex: 2, layer: 'skill_scaffold', depth: 'collapsed', inlineMeta: {},
              collapsedInvariantLine: '第二步消元', rethickenedByClock: false, personalSediments: [] },
            { blockId: 's3', parentId: 'list', outlineIndex: 3, layer: 'skill_scaffold', depth: 'collapsed', inlineMeta: {},
              collapsedInvariantLine: '第三步代入', rethickenedByClock: false, personalSediments: [] },
            { blockId: 's4', parentId: 'list', outlineIndex: 4, layer: 'skill_scaffold', depth: 'expanded', inlineMeta: {},
              rethickenedByClock: false, personalSediments: [] },
          ],
        },
      });
    }
    return Response.json({});
  }));
  const view = await mount();
  const s1Item = find('article#tb-s1').closest('li') as HTMLLIElement;
  const s4Item = find('article#tb-s4').closest('li') as HTMLLIElement;
  expect(s1Item.value).toBe(1);
  expect(s4Item.value).toBe(4);
  await clickElement(find('.tb-bundle-bar'));
  const nestedList = find('ol.tb-bundle-items') as HTMLOListElement;
  expect(nestedList.start).toBe(2);
  expect((find('article#tb-s2').closest('li') as HTMLLIElement).value).toBe(2);
  expect((find('article#tb-s3').closest('li') as HTMLLIElement).value).toBe(3);
  expect((find('article#tb-s4').closest('li') as HTMLLIElement).value).toBe(4);
  await view.unmount();
});

it('展开书签后将新挂载段落同步加入阅读位置观察并驱动阅读辅助请求', async () => {
  const aidUrls: string[] = [];
  let notify: ((entries: Partial<IntersectionObserverEntry>[]) => void) | undefined;
  const observed = new Set<Element>();
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb: (entries: Partial<IntersectionObserverEntry>[]) => void) { notify = cb; }
    observe(el: Element) { observed.add(el); }
    unobserve(el: Element) { observed.delete(el); }
    disconnect() { observed.clear(); }
  });
  stubBook();
  const baseFetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/bus/reading-aids')) aidUrls.push(url);
    return baseFetch(input, init);
  }));
  const view = await mount();
  expect([...observed].map(el => el.id)).not.toContain('tb-b1');
  await clickElement(find('.tb-bundle-bar'));
  const target = find('article#tb-b1');
  expect(observed.has(target)).toBe(true);
  await act(async () => {
    notify?.([{ target, isIntersecting: true }]);
  });
  expect(aidUrls.some(url => url.includes('blockId=b1'))).toBe(true);
  await view.unmount();
});

it('伴读进入归束段落时自动展开对应书签并高亮定位真实段落', async () => {
  stubBook();
  vi.spyOn(cloudAudioPlayer, 'play').mockResolvedValue({ ok: true, fromCache: true });
  vi.spyOn(cloudAudioPlayer, 'prefetch').mockImplementation(() => {});
  const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {});
  const view = await mount();
  expect(find('article#tb-b0')).toBeNull();
  const speakBtn = [...view.container.querySelectorAll('button')].find(el => el.textContent === '伴读')!;
  await clickElement(speakBtn);
  await flushMicrotasks(8);
  const article = find('article#tb-b0');
  expect(article).not.toBeNull();
  expect(article.classList.contains('is-speaking')).toBe(true);
  expect(scroll).toHaveBeenCalled();
  await view.unmount();
});

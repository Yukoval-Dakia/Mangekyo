// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import type { Settings } from '../api.ts';
import type { ChatLink, Resource } from '../workspace.tsx';
import {
  clearPendingScratchAsk,
  consumePendingScratchAsk,
  OPEN_DESK_LENS_EVENT,
  type OpenDeskLensDetail,
} from './desk-lens-events.ts';
import { UnifiedDeskLens } from './DeskLens.tsx';
import {
  buildScratchUserBubble,
  captureScratchPageContext,
  computeInkBounds,
  exportScratchSnapshot,
  PenScratchLayer,
  type InkStroke,
  type LassoPoint,
} from './PenScratchLayer.tsx';

const ULID_PAPER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const stubChats: Resource<ChatLink[]> = { data: [], error: false, reload() {} };
const stubSettings: Settings = {
  activeProviderId: 'p1',
  baseUrl: 'http://127.0.0.1/v1',
  model: 'gpt-4o',
  protocol: 'openai',
  reasoningEffort: 'low',
  hasKey: true,
  hasExaKey: false,
  allowSearch: false,
  mcpServers: [],
  providers: [{
    id: 'p1', label: 'Local Test', protocol: 'openai', baseUrl: 'http://127.0.0.1/v1',
    model: 'gpt-4o', reasoningEffort: 'low', hasKey: true, accountRevision: '00000000-0000-4000-8000-000000000001',
  }],
};

const STROKE_A: InkStroke = {
  id: 1,
  color: 'black',
  points: [
    { x: 40, y: 50, p: 0.5 },
    { x: 90, y: 80, p: 0.6 },
  ],
};
const STROKE_B: InkStroke = {
  id: 2,
  color: 'red',
  points: [
    { x: 320, y: 260, p: 0.5 },
    { x: 410, y: 310, p: 0.7 },
  ],
};
const LASSO_AROUND_A: readonly LassoPoint[] = [
  { x: 20, y: 30 },
  { x: 120, y: 30 },
  { x: 120, y: 110 },
  { x: 20, y: 110 },
];

describe('MAN-94 PenScratchLayer ask-here -> UnifiedDeskLens zero-form step help', () => {
  afterEach(() => {
    clearPendingScratchAsk();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('computes full-ink bounds and lasso local crop bounds cleanly without blank fallback', () => {
    expect(computeInkBounds([])).toBeNull();

    const full = computeInkBounds([STROKE_A, STROKE_B]);
    expect(full?.cropMode).toBe('ink');
    expect(full?.strokes).toHaveLength(2);
    expect(full?.bounds).toEqual({ x: 24, y: 34, width: 402, height: 292 });

    const cropped = computeInkBounds([STROKE_A, STROKE_B], LASSO_AROUND_A);
    expect(cropped?.cropMode).toBe('lasso');
    expect(cropped?.strokes.map(s => s.id)).toEqual([1]);
    expect(cropped?.bounds).toEqual({ x: 12, y: 22, width: 116, height: 96 });

    const emptyLasso: readonly LassoPoint[] = [{ x: 600, y: 600 }, { x: 650, y: 600 }, { x: 650, y: 650 }];
    const fallback = computeInkBounds([STROKE_A, STROKE_B], emptyLasso);
    expect(fallback?.cropMode).toBe('ink');
    expect(fallback?.strokes).toHaveLength(2);

    const snap = exportScratchSnapshot([STROKE_A, STROKE_B], LASSO_AROUND_A);
    expect(snap).not.toBeNull();
    expect(snap?.cropMode).toBe('lasso');
    expect(snap?.strokeCount).toBe(1);
    expect(snap?.imageDataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true);
    const svgText = new TextDecoder().decode(Uint8Array.from(atob(snap!.imageDataUrl.split(',')[1]!), c => c.charCodeAt(0)));
    expect(svgText).toContain('viewBox="12 22 116 96"');
    expect(svgText).toContain('#1b1f1c');
    expect(svgText).not.toContain('#c6382b');
  });

  it('captures bound DOM page context automatically and generates clean natural-language user bubbles', () => {
    document.body.innerHTML = `
      <main id="main-content">
        <h1>高一物理小测</h1>
        <article data-wbv2-question-id="q-item-2" aria-label="第 2 题，共 5 题"></article>
      </main>
    `;
    const paperCtx = captureScratchPageContext(`/papers/${ULID_PAPER}`);
    expect(paperCtx).toEqual({
      route: `/papers/${ULID_PAPER}`,
      paperId: ULID_PAPER,
      questionId: 'q-item-2',
      title: '第 2 题',
    });

    const bubble = buildScratchUserBubble(paperCtx, 'lasso');
    expect(bubble).toContain('第 2 题');
    expect(bubble).toContain('圈出');
    expect(bubble).not.toMatch(/不剧透|系统|协议|禁止|prompt/i);

    document.body.innerHTML = `
      <main id="main-content">
        <article data-block-id="blk-momentum"><h2>动量守恒</h2></article>
      </main>
    `;
    const textbookCtx = captureScratchPageContext('/textbooks/page');
    expect(textbookCtx).toEqual({
      route: '/textbooks/page',
      blockId: 'blk-momentum',
      title: '动量守恒',
    });
  });

  it('hides ask-here when there is no ink, reveals it once >= 1 stroke is drawn, and dispatches openDeskLens with zero persistence writes', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ recorded: true }), { status: 200 }));
    const lensEvents: OpenDeskLensDetail[] = [];
    const onLens = (ev: Event) => lensEvents.push((ev as CustomEvent<OpenDeskLensDetail>).detail);
    window.addEventListener(OPEN_DESK_LENS_EVENT, onLens);

    const hostContext = document.createElement('div');
    hostContext.innerHTML = `<main id="main-content"><article data-wbv2-question-id="q-7" aria-label="第 3 题，共 4 题"></article></main>`;
    document.body.append(hostContext);

    const view = await mountComponent(createElement(PenScratchLayer, { route: `/papers/${ULID_PAPER}`, initialOpen: true }));
    try {
      expect(view.container.querySelector('[data-pen-ask="true"]')).toBeNull();
      expect(view.container.textContent).not.toContain('问这一处');

      await act(async () => {
        window.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'pen', pointerId: 11, clientX: 60, clientY: 80, pressure: 0.6 }));
        window.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'pen', pointerId: 11, clientX: 110, clientY: 120, pressure: 0.6 }));
        window.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'pen', pointerId: 11, clientX: 110, clientY: 120, pressure: 0 }));
      });

      const askBtn = view.container.querySelector<HTMLButtonElement>('[data-pen-ask="true"]');
      expect(askBtn).not.toBeNull();
      expect(askBtn?.textContent).toBe('问这一处');
      expect(view.container.textContent).toContain('套索局部');

      await clickElement(askBtn!);
      expect(lensEvents).toHaveLength(1);
      expect(lensEvents[0]?.slot).toBe('companion');
      expect(lensEvents[0]?.scratchAsk?.persisted).toBe(false);
      expect(lensEvents[0]?.scratchAsk?.cropMode).toBe('ink');
      expect(lensEvents[0]?.scratchAsk?.strokeCount).toBe(1);
      expect(lensEvents[0]?.scratchAsk?.context).toEqual({
        route: `/papers/${ULID_PAPER}`,
        paperId: ULID_PAPER,
        questionId: 'q-7',
        title: '第 3 题',
      });
      expect(lensEvents[0]?.scratchAsk?.imageDataUrl.startsWith('data:image/')).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(OPEN_DESK_LENS_EVENT, onLens);
      await view.unmount();
      hostContext.remove();
    }
  });

  it('用圈选中心命中已授权的教材块，不把画布或笔迹写入位置', async () => {
    const page = document.createElement('main');
    Object.assign(page.dataset, { readingSource: ULID_PAPER, textbookEpoch: '4', pageRev: '2' });
    const article = document.createElement('article');
    article.dataset.blockId = 'proof';
    page.append(article);
    document.body.append(page);
    const hit = vi.fn(() => [article]);
    Object.defineProperty(document, 'elementsFromPoint', { value: hit, configurable: true });
    const view = await mountComponent(createElement(PenScratchLayer, {
      route: '/textbooks', initialOpen: true, initialStrokes: [STROKE_A, STROKE_B], initialLasso: LASSO_AROUND_A,
    }));
    try {
      await clickElement(view.container.querySelector('[data-pen-ask="true"]')!);
      expect(hit).toHaveBeenCalledWith(70, 70);
      expect(consumePendingScratchAsk()?.context.textbookAsk).toEqual({
        kind: 'ink_ask', pageId: ULID_PAPER, rev: 2, accessEpoch: '4', blockId: 'proof',
      });
    } finally {
      await view.unmount();
      Reflect.deleteProperty(document, 'elementsFromPoint');
      page.remove();
    }
  });

  it('mounts UnifiedDeskLens with pending scratch preview, logs helpExposure non-blockingly, keeps zero original writes until explicit opt-in, and cleans up on route switch', async () => {
    const calledUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      calledUrls.push(String(input));
      return new Response(JSON.stringify({ recorded: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const hostContext = document.createElement('div');
    hostContext.innerHTML = `<main id="main-content"><article data-wbv2-question-id="q-9" aria-label="第 1 题，共 3 题"></article></main>`;
    document.body.append(hostContext);

    const scratchView = await mountComponent(createElement(PenScratchLayer, {
      route: `/papers/${ULID_PAPER}`, initialOpen: true, initialStrokes: [STROKE_A, STROKE_B], initialLasso: LASSO_AROUND_A,
    }));
    await clickElement(scratchView.container.querySelector('[data-pen-ask="true"]')!);

    const lensView = await mountComponent(createElement(UnifiedDeskLens, {
      open: true, slot: 'companion', onSlotChange() {}, onClose() {}, route: `/papers/${ULID_PAPER}`,
      pageLabel: '答题书桌', settings: stubSettings, chats: stubChats, onNavigate() {}, onOpenSettings() {},
      onNavigateOriginal() {}, onReturnNavigate() {}, onAskFromBacktrace() {},
    }));
    try {
      const preview = lensView.container.querySelector('[data-scratch-preview="true"]');
      expect(preview).not.toBeNull();
      expect(preview?.textContent).toContain('套索局部');
      expect(preview?.textContent).toContain('第 1 题');
      expect(preview?.textContent).toContain('临时草稿 · 不入原件库');
      expect(preview?.textContent).toContain('留作本题草稿');

      const textarea = lensView.container.querySelector<HTMLTextAreaElement>('textarea');
      expect(textarea?.value).toContain('圈出的这一处草稿');
      expect(textarea?.value).not.toMatch(/不剧透|系统|协议/);

      expect(calledUrls).toContain(`/api/papers/${ULID_PAPER}/help-exposure`);
      expect(calledUrls.some(u => u.includes('/attachments') || u.includes('/materials') || u.includes('/intake'))).toBe(false);

      await lensView.rerender(createElement(UnifiedDeskLens, {
        open: true, slot: 'companion', onSlotChange() {}, onClose() {}, route: '/materials',
        pageLabel: '材料', settings: stubSettings, chats: stubChats, onNavigate() {}, onOpenSettings() {},
        onNavigateOriginal() {}, onReturnNavigate() {}, onAskFromBacktrace() {},
      }));
      expect(lensView.container.querySelector('[data-scratch-preview="true"]')).toBeNull();
      expect(consumePendingScratchAsk()).toBeNull();
    } finally {
      await lensView.unmount();
      await scratchView.unmount();
      hostContext.remove();
    }
  });

  it('clears pending scratch snapshot and hides ask-here immediately when learner clears ink', async () => {
    const view = await mountComponent(createElement(PenScratchLayer, {
      route: `/papers/${ULID_PAPER}`, initialOpen: true, initialStrokes: [STROKE_A],
    }));
    try {
      expect(view.container.querySelector('[data-pen-ask="true"]')).not.toBeNull();
      const clearBtn = Array.from(view.container.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === '清空');
      expect(clearBtn).toBeDefined();
      await clickElement(clearBtn!);
      expect(view.container.querySelector('[data-pen-ask="true"]')).toBeNull();
      expect(consumePendingScratchAsk()).toBeNull();
    } finally {
      await view.unmount();
    }
  });
});

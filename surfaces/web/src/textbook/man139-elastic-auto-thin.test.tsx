// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness.ts';
import { TextbookWorkspace } from './TextbookWorkspace.tsx';

const PAGE_ID = 'tb-1';
const STICKY_PIN = '先判系统外力矢量和为零再列式';

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function elasticBlock(overrides: Record<string, unknown>) {
  return {
    parentId: null, layer: 'skill_scaffold', depth: 'expanded', rethickenedByClock: false,
    inlineMeta: {}, tripwireMaskCount: 0, personalSediments: [], ...overrides,
  };
}

function pageWith(elastic: Record<string, unknown>): Record<string, unknown> {
  return {
    kind: 'textbook', id: PAGE_ID, rev: 3, title: '动量守恒', purpose: ['storage', 'teaching'], linkedConcepts: [],
    blocks: [
      { id: 'b1', parentId: null, body: { kind: 'text', text: '动量守恒的完整推导：对系统列动量定理并积分。' } },
      { id: 'b2', parentId: null, body: { kind: 'text', text: `[pin:${STICKY_PIN}] 人船模型质心不动推论` } },
    ],
    elastic,
  };
}

function stubPage(body: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/proposals')) return jsonResponse({ proposals: [] });
    if (url.includes('/api/textbooks/tb-2')) return jsonResponse({ ...body, id: 'tb-2' });
    if (url.includes(`/api/textbooks/${PAGE_ID}`)) return jsonResponse(body);
    return jsonResponse({});
  }));
}

const pressedMode = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLButtonElement>('.tb-mode-btn')].find(b => b.getAttribute('aria-pressed') === 'true')?.textContent;

describe('MAN-139 zero-switch auto thickness & in-place personal sediments', () => {
  beforeEach(() => { window.location.hash = ''; });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('opens at the server recommendedZoom, shows one faint auto-thin note, and expands all on one tap', async () => {
    stubPage(pageWith({
      recommendedZoom: 1, autoThinnedCount: 1, autoThinSummary: '已按你的掌握进度收薄了 1 段已稳基础',
      blocks: [
        elasticBlock({ blockId: 'b1', outlineIndex: 0, depth: 'collapsed', collapsedInvariantLine: '系统合外力为零则动量守恒' }),
        elasticBlock({ blockId: 'b2', outlineIndex: 1, inlineMeta: { thoughtPin: STICKY_PIN } }),
      ],
    }));
    const view = await mountComponent(<TextbookWorkspace pages={[{ id: PAGE_ID, title: '动量守恒' }]} />);
    await flushMicrotasks(8);

    expect(pressedMode(view.container)).toBe('顺手精读');
    const note = view.container.querySelector('.tb-autothin');
    expect(note?.textContent).toContain('已按你的掌握进度收薄了 1 段已稳基础');
    const folded = view.container.querySelector('article[data-block-id="b1"]');
    expect(folded?.textContent).toContain('系统合外力为零则动量守恒');
    expect(folded?.textContent).not.toContain('对系统列动量定理并积分');

    // Zero rule-config surface: no settings form, no switches, no zoom-rule dialog.
    expect(view.container.querySelectorAll('input[type="checkbox"], select, dialog')).toHaveLength(0);
    expect(view.container.textContent).not.toContain('收薄规则');

    const expand = note?.querySelector('button');
    await clickElement(expand!);
    await flushMicrotasks(4);
    expect(pressedMode(view.container)).toBe('全部展开');
    expect(view.container.querySelector('.tb-autothin')).toBeNull();
    expect(view.container.querySelector('article[data-block-id="b1"]')?.textContent).toContain('对系统列动量定理并积分');

    // A manual pick is respected afterwards: the recommendation must not take over again.
    await flushMicrotasks(8);
    expect(pressedMode(view.container)).toBe('全部展开');
    await act(async () => {
      window.location.hash = '#textbook=tb-2';
      window.dispatchEvent(new Event('hashchange'));
    });
    await flushMicrotasks(8);
    expect(pressedMode(view.container)).toBe('顺手精读');
    expect(view.container.querySelector('.tb-autothin')).not.toBeNull();
    await view.unmount();
  });

  it('floats dated personal traces at the block top without rewriting the sticky original', async () => {
    stubPage(pageWith({
      recommendedZoom: 1, autoThinnedCount: 0, autoThinSummary: '',
      blocks: [
        elasticBlock({ blockId: 'b1', outlineIndex: 0 }),
        elasticBlock({
          blockId: 'b2', outlineIndex: 1, inlineMeta: { thoughtPin: STICKY_PIN },
          personalSediments: [
            { kind: 'mistake', sourceLabel: '错因', date: '2026-12-02', text: '把摩擦力漏算进系统外力', anchor: { id: 'mc-1', rev: 2 } },
          ],
        }),
      ],
    }));
    const view = await mountComponent(<TextbookWorkspace pages={[{ id: PAGE_ID, title: '动量守恒' }]} />);
    await flushMicrotasks(8);

    const strip = view.container.querySelector('.tb-sediments');
    expect(strip).not.toBeNull();
    const mistake = view.container.querySelector('[data-sediment-kind="mistake"]');
    expect(mistake?.querySelector('.tb-sediment-label')?.textContent).toBe('2026-12-02 · 错因');
    expect(mistake?.querySelector('.tb-sediment-text')?.textContent).toBe('把摩擦力漏算进系统外力');
    expect(mistake?.querySelector('a')?.getAttribute('href')).toBe('/materials/records/mc-1');
    // The pin is already on screen as the learner's own sticky note, so it is not duplicated as a sediment.
    expect(view.container.querySelector('[data-sediment-kind="thought_pin"]')).toBeNull();
    expect(view.container.textContent).toContain(`📌 ${STICKY_PIN}`);
    expect(view.container.textContent).toContain('人船模型质心不动推论');
    expect(view.container.querySelector('.tb-autothin')).toBeNull();
    await view.unmount();
  });

  it('follows campaign and beginner recommendations on first load', async () => {
    stubPage(pageWith({
      recommendedZoom: 2, autoThinnedCount: 0, autoThinSummary: '',
      blocks: [elasticBlock({ blockId: 'b1', outlineIndex: 0 }), elasticBlock({ blockId: 'b2', outlineIndex: 1 })],
    }));
    const exam = await mountComponent(<TextbookWorkspace pages={[{ id: PAGE_ID, title: '动量守恒' }]} />);
    await flushMicrotasks(8);
    expect(pressedMode(exam.container)).toBe('脉络骨架');
    expect(exam.container.querySelector('.tb-autothin')).toBeNull();
    await exam.unmount();

    stubPage(pageWith({
      recommendedZoom: 0, autoThinnedCount: 0, autoThinSummary: '',
      blocks: [elasticBlock({ blockId: 'b1', outlineIndex: 0 }), elasticBlock({ blockId: 'b2', outlineIndex: 1 })],
    }));
    const beginner = await mountComponent(<TextbookWorkspace pages={[{ id: PAGE_ID, title: '动量守恒' }]} />);
    await flushMicrotasks(8);
    expect(pressedMode(beginner.container)).toBe('全部展开');
    expect(beginner.container.textContent).toContain('对系统列动量定理并积分');
    await beginner.unmount();
  });
});

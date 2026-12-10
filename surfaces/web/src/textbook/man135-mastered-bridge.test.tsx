// @vitest-environment happy-dom
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import { OPEN_DESK_LENS_EVENT } from '../shell/desk-lens-events.ts';
import { MasteredBridgeStrip, type MasteredBridgeData } from './MasteredBridgeStrip.tsx';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const BRIDGE: MasteredBridgeData = {
  edgeId: 'edge-1',
  sourceConceptId: 'c-math-integral',
  sourceTitle: '定积分微元法',
  sourceDiscipline: '数学',
  targetConceptId: 'c-physics-work',
  targetTitle: '变力做功',
  targetDiscipline: '物理',
  quietLine: '旧知引桥 · 你上个月在《定积分微元法》已稳过同一骨架',
  sourceForm: 'S = ∫ f(x) dx',
  targetForm: 'W = ∫ F(x) dx',
  sharedCore: '把连续变化量切分为无限小微元再求和',
  provenanceRef: {
    label: '回看当年原题',
    href: '/papers/p1',
    sourceId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
    sourceRev: 1,
  },
};

describe('MAN-135 MasteredBridgeStrip quiet margin UI', () => {
  it('renders 1 quiet line by default, expands in-place to 2-line progressive alignment with ReferenceWorkslot link, and collapses back', async () => {
    const events: unknown[] = [];
    const onLens = (e: Event) => events.push((e as CustomEvent).detail);
    window.addEventListener(OPEN_DESK_LENS_EVENT, onLens);
    try {
      const view = await mountComponent(createElement(MasteredBridgeStrip, { bridge: BRIDGE }));
      cleanups.push(view.unmount);

      const toggle = view.container.querySelector<HTMLButtonElement>('.tb-mastered-bridge-toggle');
      expect(toggle?.textContent).toBe(BRIDGE.quietLine);
      expect(toggle?.getAttribute('aria-expanded')).toBe('false');
      expect(view.container.querySelector('.tb-mastered-bridge-body')).toBeNull();
      expect(view.container.querySelector('input, select, form, dialog, svg')).toBeNull();

      await clickElement(toggle!);
      expect(toggle?.getAttribute('aria-expanded')).toBe('true');
      const body = view.container.querySelector('.tb-mastered-bridge-body');
      expect(body?.textContent).toContain('S = ∫ f(x) dx');
      expect(body?.textContent).toContain('W = ∫ F(x) dx');
      expect(body?.textContent).toContain('把连续变化量切分为无限小微元再求和');

      const refBtn = view.container.querySelector<HTMLButtonElement>('.tb-mastered-bridge-ref');
      expect(refBtn?.textContent).toBe('回看当年原题');
      await clickElement(refBtn!);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ slot: 'reference', backtrace: { title: '回看当年原题', conceptId: 'c-math-integral' } });

      await clickElement(toggle!);
      expect(toggle?.getAttribute('aria-expanded')).toBe('false');
      expect(view.container.querySelector('.tb-mastered-bridge-body')).toBeNull();
    } finally {
      window.removeEventListener(OPEN_DESK_LENS_EVENT, onLens);
    }
  });

  it('renders zero DOM noise when no mastered bridge matches', async () => {
    const view = await mountComponent(createElement(MasteredBridgeStrip, { bridge: null }));
    cleanups.push(view.unmount);
    expect(view.container.innerHTML).toBe('');
  });
});

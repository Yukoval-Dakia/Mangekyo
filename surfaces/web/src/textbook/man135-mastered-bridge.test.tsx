// @vitest-environment happy-dom
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import { ClassroomHandoutPane } from '../ClassroomHandoutPane.tsx';
import type { Classroom } from '../classroom-contract.ts';
import { OPEN_REFERENCE_EVENT } from '../shell/AppShell.tsx';
import { MasteredBridgeStrip, type MasteredBridgeData } from './MasteredBridgeStrip.tsx';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.unstubAllGlobals();
});

const BRIDGE: MasteredBridgeData = {
  edgeId: 'edge-1',
  sourceConceptId: 'c-math-integral',
  sourceTitle: '定积分微元法',
  sourceDiscipline: '数学',
  targetConceptId: 'c-physics-work',
  targetTitle: '变力做功',
  targetDiscipline: '物理',
  quietLine: '旧知引桥 · 你至少两周前已掌握《定积分微元法》',
  sourceForm: 'S = ∫ f(x) dx',
  targetForm: 'W = ∫ F(x) dx',
  sharedCore: '把连续变化量切分为无限小微元再求和',
  provenanceRef: {
    label: '回看原题',
    ref: 'mkref1.question',
  },
};

describe('MAN-135 MasteredBridgeStrip quiet margin UI', () => {
  it('expands one line into an alignment and a pinned ReferenceWorkslot link, then collapses', async () => {
    const events: unknown[] = [];
    const onReference = (e: Event) => events.push((e as CustomEvent).detail);
    window.addEventListener(OPEN_REFERENCE_EVENT, onReference);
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
      expect(refBtn?.textContent).toBe('回看原题');
      await clickElement(refBtn!);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ title: '回看原题', ref: 'mkref1.question' });

      await clickElement(toggle!);
      expect(toggle?.getAttribute('aria-expanded')).toBe('false');
      expect(view.container.querySelector('.tb-mastered-bridge-body')).toBeNull();
    } finally {
      window.removeEventListener(OPEN_REFERENCE_EVENT, onReference);
    }
  });

  it('anchors one bridge to the first eligible classroom explanation and clears it during care pause', async () => {
    const requests: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      if (!url.includes('/bus/reading-aids')) return Response.json({ patterns: [], quietMode: true });
      requests.push(url);
      return Response.json({ comparison: null, prerequisites: [], masteredBridge: BRIDGE });
    });
    const room: Classroom = {
      id: 'room', rev: 3, topic: '做功', minutes: 20, status: 'active', sessionId: 'session', steps: [], activeStepId: null,
      handout: {
        version: 2, rev: 1,
        blocks: ['intro', 'detail'].map(id => ({
          id, kind: 'explanation', title: id, status: 'unpresented', markdown: '变力做功', conceptId: BRIDGE.targetConceptId,
        })),
      },
    };
    const pane = (room: Classroom) => createElement(ClassroomHandoutPane, {
      room, focusedBlockId: null, archiving: false, onFocusBlock: vi.fn(), onRoomUpdated: vi.fn(), onArchive: async () => true,
    });
    const view = await mountComponent(pane(room));
    cleanups.push(view.unmount);
    expect(requests).toEqual(['/api/bus/reading-aids?sourceId=room&rev=3&blockId=intro']);
    expect(view.container.querySelectorAll('.tb-mastered-bridge')).toHaveLength(1);
    expect(view.container.querySelector('#handout-block-intro .tb-mastered-bridge')?.textContent).toBe(BRIDGE.quietLine);
    await view.rerender(pane({ ...room, carePause: true }));
    expect(view.container.querySelector('.tb-mastered-bridge')).toBeNull();
    expect(requests).toHaveLength(1);
  });

  it('renders zero DOM noise when no mastered bridge matches', async () => {
    const view = await mountComponent(createElement(MasteredBridgeStrip, { bridge: null }));
    cleanups.push(view.unmount);
    expect(view.container.innerHTML).toBe('');
  });
});

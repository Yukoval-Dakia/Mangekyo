import { describe, expect, it } from 'vitest';
import { GENUI_CAPABILITY_REFERENCE, MICRO_CANVAS_KIT_CSS, MICRO_CANVAS_KIT_SCRIPT } from './micro-canvas-kit.ts';
import { hasForbiddenCanvasCode } from './normalize.ts';

describe('micro-canvas-kit', () => {
  it('provides M3E publication CSS classes without external URLs', () => {
    expect(MICRO_CANVAS_KIT_CSS).toContain('.mk-stack');
    expect(MICRO_CANVAS_KIT_CSS).toContain('.mk-tabs');
    expect(MICRO_CANVAS_KIT_CSS).toContain('.mk-stepper');
    expect(MICRO_CANVAS_KIT_CSS).toContain('.mk-carousel');
    expect(MICRO_CANVAS_KIT_CSS).toContain('.mk-kpi-strip');
    expect(MICRO_CANVAS_KIT_CSS).toContain('math[display="block"]');
    expect(hasForbiddenCanvasCode(MICRO_CANVAS_KIT_CSS)).toBe(false);
  });

  it('documents neutral GenUI capabilities and security boundaries without external URLs', () => {
    expect(GENUI_CAPABILITY_REFERENCE).toContain('InteractiveArtifactV2');
    expect(GENUI_CAPABILITY_REFERENCE).toContain('micro_canvas');
    expect(GENUI_CAPABILITY_REFERENCE).toContain('window.MangekyoCanvas');
    expect(GENUI_CAPABILITY_REFERENCE).toContain('assessment_contract');
    expect(GENUI_CAPABILITY_REFERENCE).not.toMatch(/https?:\/\//i);
  });

  it('compiles and boots frozen window.MangekyoCanvas runtime helpers in an isolated sandbox', () => {
    const posted: unknown[] = [];
    let heightSynced = 0;
    const mathTargets: Record<string, unknown> = {};
    const state: Record<string, unknown> = {};
    const bridgePatches: unknown[] = [];

    class FakeEl {
      nodeType = 1;
      nodeName: string;
      attrs = new Map<string, string>();
      dataset: Record<string, string> = {};
      childNodes: FakeEl[] = [];
      listeners = new Map<string, Array<(ev: unknown) => void>>();
      textContent = '';
      innerHTML = '';
      disabled = false;
      scrollWidth = 600;
      clientWidth = 200;
      scrollLeft = 0;
      parentNode: FakeEl | null = null;
      nodeValue: string | null = null;
      classList = {
        set: new Set<string>(),
        toggle(cls: string, on?: boolean) {
          if (on === undefined) {
            if (this.set.has(cls)) this.set.delete(cls);
            else this.set.add(cls);
          } else if (on) this.set.add(cls);
          else this.set.delete(cls);
        },
        add(cls: string) { this.set.add(cls); },
        contains(cls: string) { return this.set.has(cls); },
      };
      get attributes() {
        return [...this.attrs.entries()].map(([name, value]) => ({ name, value }));
      }
      get lastChild(): FakeEl | null { return this.childNodes[this.childNodes.length - 1] ?? null; }
      constructor(tag: string) { this.nodeName = tag.toUpperCase(); }
      setAttribute(k: string, v: string) { this.attrs.set(k, v); }
      getAttribute(k: string) { return this.attrs.get(k) ?? null; }
      removeAttribute(k: string) { this.attrs.delete(k); }
      hasAttribute(k: string) { return this.attrs.has(k); }
      appendChild(child: FakeEl) { child.parentNode = this; this.childNodes.push(child); return child; }
      removeChild(child: FakeEl) {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) this.childNodes.splice(idx, 1);
        child.parentNode = null;
        return child;
      }
      replaceChild(next: FakeEl, old: FakeEl) {
        const idx = this.childNodes.indexOf(old);
        if (idx >= 0) { next.parentNode = this; this.childNodes[idx] = next; old.parentNode = null; }
        return old;
      }
      cloneNode() {
        const copy = new FakeEl(this.nodeName);
        copy.nodeType = this.nodeType;
        copy.nodeValue = this.nodeValue;
        copy.attrs = new Map(this.attrs);
        return copy;
      }
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      click() {
        for (const fn of this.listeners.get('click') ?? []) fn({});
      }
      keydown(key: string) {
        for (const fn of this.listeners.get('keydown') ?? []) fn({ key, preventDefault() {} });
      }
      focus() {}
      querySelectorAll(sel: string): FakeEl[] {
        if (sel === '[role=tab][data-tab]') return this.childNodes.filter(c => c.getAttribute('role') === 'tab' && c.hasAttribute('data-tab'));
        if (sel === '[data-panel]') return this.childNodes.filter(c => c.hasAttribute('data-panel'));
        if (sel === '[data-step-pane]') return this.childNodes.filter(c => c.hasAttribute('data-step-pane'));
        if (sel === '[data-step-dot]') return this.childNodes.filter(c => c.hasAttribute('data-step-dot'));
        if (sel === '[data-choice]') return this.childNodes.filter(c => c.hasAttribute('data-choice'));
        if (sel === '[data-mk-tabs]') return this.childNodes.filter(c => c.hasAttribute('data-mk-tabs'));
        if (sel === '[data-mk-stepper]') return this.childNodes.filter(c => c.hasAttribute('data-mk-stepper'));
        if (sel === '[data-mk-carousel]') return this.childNodes.filter(c => c.hasAttribute('data-mk-carousel'));
        if (sel === '[data-tex],[data-tex-block]') return this.childNodes.filter(c => c.hasAttribute('data-tex') || c.hasAttribute('data-tex-block'));
        return [];
      }
      querySelector(sel: string): FakeEl | null {
        if (sel === '[data-step-prev]') return this.childNodes.find(c => c.hasAttribute('data-step-prev')) ?? null;
        if (sel === '[data-step-next]') return this.childNodes.find(c => c.hasAttribute('data-step-next')) ?? null;
        if (sel === '[data-carousel-track],.mk-carousel-track') return this.childNodes.find(c => c.hasAttribute('data-carousel-track')) ?? null;
        if (sel === '[data-carousel-prev]') return this.childNodes.find(c => c.hasAttribute('data-carousel-prev')) ?? null;
        if (sel === '[data-carousel-next]') return this.childNodes.find(c => c.hasAttribute('data-carousel-next')) ?? null;
        return null;
      }
    }

    const fakeDoc = {
      createElement: (tag: string) => new FakeEl(tag),
      createElementNS: (_ns: string, tag: string) => new FakeEl(tag),
      createTextNode: (text: string) => Object.assign(new FakeEl('#text'), { nodeType: 3, textContent: text }),
      getElementById: () => null,
      body: new FakeEl('body'),
    };
    const fakeWindow: Record<string, unknown> = {
      MangekyoBridge: {
        setState: (patch: unknown) => bridgePatches.push(patch),
      },
    };

    const runner = new Function(
      'window',
      'document',
      'post',
      'syncHeight',
      'mathTargets',
      'state',
      MICRO_CANVAS_KIT_SCRIPT,
    );
    runner(fakeWindow, fakeDoc, (msg: unknown) => posted.push(msg), () => { heightSynced += 1; }, mathTargets, state);

    const kit = fakeWindow.MangekyoCanvas as {
      el: (t: string, a?: Record<string, unknown>, c?: unknown) => FakeEl;
      svg: (t: string, a?: Record<string, unknown>, c?: unknown) => FakeEl;
      clamp: (v: number, lo: number, hi: number) => number;
      lerp: (a: number, b: number, t: number) => number;
      fmt: (v: unknown, d?: number) => string;
      snap: (v: number, detents: number[], eps: number) => number;
      math: (el: FakeEl, tex: string, display?: boolean) => void;
      tabs: (root: FakeEl, opts?: { stateKey?: string }) => { activate: (id: string, persist?: boolean) => void } | null;
      stepper: (root: FakeEl, opts?: { stateKey?: string }) => { go: (i: number, persist?: boolean) => void; current: () => number } | null;
      carousel: (root: FakeEl) => { step: (dir: number) => void; update: () => void } | null;
      toggleGroup: (root: FakeEl, attr: string, onSelect?: (v: string) => void) => { pick: (v: string) => void } | null;
      morph: (parent: FakeEl, nextHtml: string) => void;
      hydrateAuto: (root?: FakeEl) => void;
    };

    expect(Object.isFrozen(kit)).toBe(true);
    expect(kit.clamp(15, 0, 10)).toBe(10);
    expect(kit.clamp(-5, 0, 10)).toBe(0);
    expect(kit.lerp(10, 20, 0.25)).toBe(12.5);
    expect(kit.fmt(3.14159, 2)).toBe('3.14');
    expect(kit.fmt(Number.NaN, 2)).toBe('');
    expect(kit.snap(1.03, [0, 1, 2], 0.05)).toBe(1);
    expect(kit.snap(1.4, [0, 1, 2], 0.05)).toBe(1.4);

    let clicked = 0;
    const btn = kit.el('button', { id: 'b1', onClick: () => { clicked += 1; } }, ['点我']);
    btn.click();
    expect(clicked).toBe(1);
    expect(kit.svg('circle', { r: 5 }).getAttribute('r')).toBe('5');

    // Math bridge request
    const formulaEl = kit.el('span');
    kit.math(formulaEl, 'x^2 + 1', true);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ type: 'mangekyo:math', tex: 'x^2 + 1', display: true });

    // Tabs binding
    const tabRoot = kit.el('div', {}, [
      kit.el('button', { role: 'tab', 'data-tab': 't1' }, 'One'),
      kit.el('button', { role: 'tab', 'data-tab': 't2' }, 'Two'),
      kit.el('div', { 'data-panel': 't1' }),
      kit.el('div', { 'data-panel': 't2' }),
    ]);
    const tabsApi = kit.tabs(tabRoot, { stateKey: 'activeTab' });
    expect(tabsApi).not.toBeNull();
    tabRoot.childNodes[1]!.click();
    expect(tabRoot.childNodes[1]!.getAttribute('aria-selected')).toBe('true');
    expect(tabRoot.childNodes[3]!.classList.contains('is-active')).toBe(true);
    expect(bridgePatches).toContainEqual({ activeTab: 't2' });

    // Stepper binding
    const stepRoot = kit.el('div', {}, [
      kit.el('div', { 'data-step-pane': '0' }),
      kit.el('div', { 'data-step-pane': '1' }),
      kit.el('button', { 'data-step-dot': '0' }),
      kit.el('button', { 'data-step-dot': '1' }),
      kit.el('button', { 'data-step-prev': '' }),
      kit.el('button', { 'data-step-next': '' }),
    ]);
    const stepperApi = kit.stepper(stepRoot, { stateKey: 'stepIdx' });
    expect(stepperApi?.current()).toBe(0);
    stepRoot.childNodes[5]!.click();
    expect(stepperApi?.current()).toBe(1);
    expect(bridgePatches).toContainEqual({ stepIdx: 1 });

    // ToggleGroup binding
    const picks: string[] = [];
    const tgRoot = kit.el('div', {}, [
      kit.el('button', { 'data-choice': 'a' }),
      kit.el('button', { 'data-choice': 'b' }),
    ]);
    kit.toggleGroup(tgRoot, 'data-choice', v => picks.push(v));
    tgRoot.childNodes[1]!.click();
    expect(picks).toEqual(['b']);

    // Tab keyboard navigation
    tabRoot.childNodes[1]!.keydown('ArrowLeft');
    expect(tabRoot.childNodes[0]!.getAttribute('aria-selected')).toBe('true');

    // Carousel binding
    const carTrack = kit.el('div', { 'data-carousel-track': '' });
    const carPrev = kit.el('button', { 'data-carousel-prev': '' });
    const carNext = kit.el('button', { 'data-carousel-next': '' });
    const carRoot = kit.el('div', {}, [carTrack, carPrev, carNext]);
    const carApi = kit.carousel(carRoot);
    expect(carApi).not.toBeNull();
    expect(carPrev.disabled).toBe(true);
    carNext.click();
    expect(carTrack.scrollLeft).toBeGreaterThan(0);

    // Morph fallback when template.content is absent + hydrateAuto math/widgets
    const morphHost = kit.el('div');
    kit.morph(morphHost, '<p>hello</p>');
    expect(morphHost.innerHTML).toBe('<p>hello</p>');

    const autoRoot = kit.el('div', {}, [
      kit.el('span', { 'data-tex': 'a+b' }),
      kit.el('div', { 'data-tex-block': '\\int_0^1 x dx' }),
    ]);
    kit.hydrateAuto(autoRoot);
    expect(posted.length).toBeGreaterThanOrEqual(3);
    expect(heightSynced).toBeGreaterThan(0);
  });
});

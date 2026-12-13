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
    expect(MICRO_CANVAS_KIT_CSS).toContain('.mk-draggable');
    expect(MICRO_CANVAS_KIT_CSS).toContain('[data-sym]');
    expect(MICRO_CANVAS_KIT_CSS).toContain('math[display="block"]');
    expect(hasForbiddenCanvasCode(MICRO_CANVAS_KIT_CSS)).toBe(false);
  });

  it('MAN-277 seeds theme ink without overriding authored SVG paints or luminance masks', () => {
    expect(MICRO_CANVAS_KIT_CSS).toContain(':where(svg:not([color])) { color: var(--on-surface, #181c19); }');
    expect(MICRO_CANVAS_KIT_CSS).toContain(':where(svg:not([fill])) { fill: currentColor; }');
    expect(MICRO_CANVAS_KIT_CSS).toContain(':where(svg svg:not([fill])) { fill: inherit; }');
    expect(MICRO_CANVAS_KIT_CSS).toContain(':where(svg text:not([fill]), svg tspan:not([fill])) { fill: inherit; }');
    expect(MICRO_CANVAS_KIT_CSS).toContain(':where(svg mask:not([fill])) { fill: initial; }');
    expect(MICRO_CANVAS_KIT_CSS).not.toMatch(/svg line|svg polyline/);
  });

  it('documents neutral GenUI capabilities and security boundaries without external URLs', () => {
    expect(GENUI_CAPABILITY_REFERENCE).toContain('InteractiveArtifactV2');
    expect(GENUI_CAPABILITY_REFERENCE).toContain('micro_canvas');
    expect(GENUI_CAPABILITY_REFERENCE).toContain('window.MangekyoCanvas.drag');
    expect(GENUI_CAPABILITY_REFERENCE).toContain('data-sym');
    expect(GENUI_CAPABILITY_REFERENCE).toContain('highlightSym');
    expect(GENUI_CAPABILITY_REFERENCE).toContain('syncSymValue');
    expect(GENUI_CAPABILITY_REFERENCE).toContain('>3');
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

  it('supports MangekyoCanvas.drag SVG viewBox mapping, 1D/2D constraints, magnetic snap, pointer capture, and data-sym sync', () => {
    const state: Record<string, unknown> = {};
    const bridgePatches: Array<Record<string, unknown>> = [];
    const windowListeners = new Map<string, Array<(ev: unknown) => void>>();

    class SvgFakeEl {
      nodeType = 1;
      nodeName: string;
      attrs = new Map<string, string>();
      dataset: Record<string, string> = {};
      style: Record<string, string> = {};
      childNodes: SvgFakeEl[] = [];
      listeners = new Map<string, Array<(ev: unknown) => void>>();
      parentNode: SvgFakeEl | null = null;
      ownerSVGElement: SvgFakeEl | null = null;
      textContent = '';
      captured: number[] = [];
      released: number[] = [];
      rect = { left: 10, top: 20, width: 400, height: 200 };
      ctmScale: { sx: number; sy: number; ox: number; oy: number } | null = null;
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
        remove(cls: string) { this.set.delete(cls); },
        contains(cls: string) { return this.set.has(cls); },
      };
      constructor(tag: string) { this.nodeName = tag; }
      setAttribute(k: string, v: string) { this.attrs.set(k, v); }
      getAttribute(k: string) { return this.attrs.get(k) ?? null; }
      removeAttribute(k: string) { this.attrs.delete(k); }
      hasAttribute(k: string) { return this.attrs.has(k); }
      appendChild(child: SvgFakeEl) {
        child.parentNode = this;
        if (this.nodeName.toLowerCase() === 'svg') child.ownerSVGElement = this;
        else if (this.ownerSVGElement) child.ownerSVGElement = this.ownerSVGElement;
        this.childNodes.push(child);
        return child;
      }
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      removeEventListener(type: string, fn: (ev: unknown) => void) {
        const list = this.listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      }
      emit(type: string, ev: Record<string, unknown>) {
        for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
      }
      setPointerCapture(id: number) { this.captured.push(id); }
      releasePointerCapture(id: number) { this.released.push(id); }
      getBoundingClientRect() { return this.rect; }
      getScreenCTM() {
        if (!this.ctmScale) return null;
        const { sx, sy, ox, oy } = this.ctmScale;
        return {
          inverse: () => ({ sx, sy, ox, oy }),
        };
      }
      createSVGPoint() {
        return {
          x: 0,
          y: 0,
          matrixTransform(inv: { sx: number; sy: number; ox: number; oy: number }) {
            return { x: (this.x - inv.ox) / inv.sx, y: (this.y - inv.oy) / inv.sy };
          },
        };
      }
      querySelectorAll(sel: string): SvgFakeEl[] {
        const all: SvgFakeEl[] = [];
        const walk = (node: SvgFakeEl) => {
          for (const c of node.childNodes) {
            if (
              (sel === '[data-sym]' && c.hasAttribute('data-sym')) ||
              (sel === '[data-sym-value]' && c.hasAttribute('data-sym-value'))
            ) all.push(c);
            walk(c);
          }
        };
        walk(this);
        return all;
      }
    }

    const mcRoot = new SvgFakeEl('div');
    const fakeDoc = {
      createElement: (tag: string) => new SvgFakeEl(tag),
      createElementNS: (_ns: string, tag: string) => new SvgFakeEl(tag),
      createTextNode: (text: string) => Object.assign(new SvgFakeEl('#text'), { nodeType: 3, textContent: text }),
      getElementById: (id: string) => (id === 'mc-root' ? mcRoot : null),
      body: mcRoot,
    };
    const fakeWindow: Record<string, unknown> = {
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const list = windowListeners.get(type) ?? [];
        list.push(fn);
        windowListeners.set(type, list);
      },
      MangekyoBridge: {
        setState: (patch: Record<string, unknown>) => {
          Object.assign(state, patch);
          bridgePatches.push(patch);
        },
      },
    };

    const runner = new Function('window', 'document', 'post', 'syncHeight', 'mathTargets', 'state', MICRO_CANVAS_KIT_SCRIPT);
    runner(fakeWindow, fakeDoc, () => {}, () => {}, {}, state);

    const kit = fakeWindow.MangekyoCanvas as {
      drag: (el: SvgFakeEl, opts?: Record<string, unknown>) => { getPoint: () => { x: number; y: number }; destroy: () => void };
      highlightSym: (key: string | null) => void;
      syncSymValue: (key: string, text: string | number) => void;
      hydrateAuto: (root?: SvgFakeEl) => void;
    };

    // 1. 1D axis:'x' + bounds + magnetic snap + viewBox fallback mapping (rect 400x200 -> viewBox 0 0 200 100 => scale 2)
    const svg1 = new SvgFakeEl('svg');
    svg1.setAttribute('viewBox', '0 0 200 100');
    svg1.rect = { left: 10, top: 20, width: 400, height: 200 };
    const handle1 = new SvgFakeEl('circle');
    handle1.setAttribute('cx', '40');
    handle1.setAttribute('cy', '50');
    handle1.setAttribute('data-sym', 'theta');
    const readout = new SvgFakeEl('span');
    readout.setAttribute('data-sym-value', 'regime');
    svg1.appendChild(handle1);
    mcRoot.appendChild(svg1);
    mcRoot.appendChild(readout);

    const dragged: Array<{ x: number; y: number; snapped: unknown; pointerType: string }> = [];
    const snappedEvents: Array<{ label?: string | undefined; x: number }> = [];
    const ended: Array<{ x: number; y: number }> = [];

    const drag1 = kit.drag(handle1, {
      axis: 'x',
      bounds: { minX: 20, maxX: 180 },
      snap: [{ x: 100, label: '45°', threshold: 6 }, { x: 180, label: '90°', threshold: 6 }],
      onDrag: (pt: { x: number; y: number }, info: { snapped: unknown; pointerType: string }) =>
        dragged.push({ x: pt.x, y: pt.y, snapped: info.snapped, pointerType: info.pointerType }),
      onSnap: (s: { label?: string }, pt: { x: number }) => snappedEvents.push({ label: s.label, x: pt.x }),
      onEnd: (pt: { x: number; y: number }) => ended.push(pt),
    });

    expect(handle1.classList.contains('mk-draggable')).toBe(true);
    expect(handle1.style.touchAction).toBe('none');

    // Secondary mouse button must be ignored
    handle1.emit('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 2, clientX: 90, clientY: 120 });
    expect(handle1.captured).toEqual([]);

    // Apple Pencil / pen pointerdown at viewBox x=40 (clientX = 10 + 40*2 = 90)
    handle1.emit('pointerdown', { pointerId: 7, pointerType: 'pen', button: 0, clientX: 90, clientY: 120 });
    expect(handle1.captured).toEqual([7]);
    expect(handle1.classList.contains('is-dragging')).toBe(true);
    expect(bridgePatches).toContainEqual({ __symActive: 'theta' });
    expect(handle1.getAttribute('data-sym-active')).toBe('true');

    // Different pointerId move must be ignored
    handle1.emit('pointermove', { pointerId: 99, pointerType: 'touch', clientX: 200, clientY: 120 });
    expect(dragged).toHaveLength(0);

    // Drag near 45° snap (viewBox x=97 -> clientX = 10 + 97*2 = 204; clientY varies wildly but axis:'x' locks y=50)
    handle1.emit('pointermove', { pointerId: 7, pointerType: 'pen', clientX: 204, clientY: 180 });
    expect(dragged[0]).toMatchObject({ x: 100, y: 50, pointerType: 'pen' });
    expect(snappedEvents).toEqual([{ label: '45°', x: 100 }]);
    expect(handle1.getAttribute('data-snapped')).toBe('true');
    expect(handle1.getAttribute('data-snap-label')).toBe('45°');

    // Moving slightly within the same snap does not duplicate onSnap
    handle1.emit('pointermove', { pointerId: 7, pointerType: 'pen', clientX: 206, clientY: 180 });
    expect(snappedEvents).toHaveLength(1);

    // Drag beyond bounds minX=20 (viewBox x=-10 -> clientX = -10)
    handle1.emit('pointermove', { pointerId: 7, pointerType: 'pen', clientX: -10, clientY: 120 });
    expect(dragged[2]).toMatchObject({ x: 20, y: 50, snapped: null });
    expect(handle1.getAttribute('data-snapped')).toBeNull();

    // Pointerup releases capture, clears dragging + sym highlight
    handle1.emit('pointerup', { pointerId: 7, pointerType: 'pen', clientX: -10, clientY: 120 });
    expect(handle1.released).toEqual([7]);
    expect(handle1.classList.contains('is-dragging')).toBe(false);
    expect(ended).toEqual([{ x: 20, y: 50 }]);
    expect(bridgePatches[bridgePatches.length - 1]).toEqual({ __symActive: null });
    expect(drag1.getPoint()).toEqual({ x: 20, y: 50 });

    // Destroy detaches listeners
    drag1.destroy();
    handle1.emit('pointerdown', { pointerId: 8, pointerType: 'mouse', button: 0, clientX: 150, clientY: 120 });
    expect(handle1.captured).toEqual([7]);

    // 2. 2D custom constrain(pt) (unit circle radius=100) + getScreenCTM mapping + 2D snap
    const svg2 = new SvgFakeEl('svg');
    svg2.ctmScale = { sx: 2, sy: 2, ox: 50, oy: 40 };
    const handle2 = new SvgFakeEl('circle');
    handle2.setAttribute('cx', '100');
    handle2.setAttribute('cy', '0');
    svg2.appendChild(handle2);
    const arcPts: Array<{ x: number; y: number }> = [];
    kit.drag(handle2, {
      constrain: (pt: { x: number; y: number }) => {
        const r = Math.hypot(pt.x, pt.y) || 1;
        return { x: (pt.x / r) * 100, y: (pt.y / r) * 100 };
      },
      snap: [{ x: 0, y: 100, label: '90°', threshold: 8 }],
      onDrag: (pt: { x: number; y: number }) => arcPts.push(pt),
    });
    // CTM maps clientX = 50 + 2*x, clientY = 40 + 2*y
    handle2.emit('pointerdown', { pointerId: 3, pointerType: 'touch', clientX: 250, clientY: 40 });
    // Move to raw (4, 150) -> normalized to radius 100 (~2.66, 99.96) -> within threshold 8 of (0, 100)!
    handle2.emit('pointermove', { pointerId: 3, pointerType: 'touch', clientX: 58, clientY: 340 });
    expect(arcPts[0]).toEqual({ x: 0, y: 100 });
    handle2.emit('pointercancel', { pointerId: 3, pointerType: 'touch' });
    expect(handle2.released).toEqual([3]);

    // 3. syncSymValue & echo-free incoming mangekyo:state
    kit.syncSymValue('regime', '临界静止');
    expect(readout.textContent).toBe('临界静止');
    expect(bridgePatches[bridgePatches.length - 1]).toEqual({ __symValues: { regime: '临界静止' } });

    const patchCountBefore = bridgePatches.length;
    for (const fn of windowListeners.get('mangekyo:state') ?? []) {
      fn({ detail: { __symActive: 'theta', __symValues: { regime: '已滑动' } } });
    }
    expect(handle1.getAttribute('data-sym-active')).toBe('true');
    expect(readout.textContent).toBe('已滑动');
    expect(bridgePatches.length).toBe(patchCountBefore);
  });
});

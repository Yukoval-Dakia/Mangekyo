// @vitest-environment happy-dom
import { createContext, runInContext } from 'node:vm';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SIM_CHANNEL, SIM_SHELL } from '@mangekyo/presentation-runtime/mkx';
import { clickElement, mountComponent, setInputValue, type MountedHarness } from '../../__tests__/dom-harness.ts';
import MathText from '../../math-text.tsx';
import { createPageDocStateStore, PageDocStateProvider } from '../page-doc-state.ts';
import { MkxBlock } from './MkxBlock.tsx';

const opening = '<Sim width={320} height="180" fps={60} controls bind={["B","v","moving","label"]}>';
const rods = `
function onReset(s, sim) {
  s.v = 6;
  s.other = 0;
  sim.setState({ v: s.v, moving: false, label: "静止", secret: 1 });
}
function onStep(dt, s, sim) {
  const impulse = sim.sym.B ** 2 * (s.v - s.other) * dt;
  s.v -= impulse;
  s.other += impulse;
  sim.setState({ v: s.v, moving: true, label: "感应", B: NaN });
}
function onDraw(ctx, s, sim, theme) {
  if (![ctx, sim, sim.pointer, sim.sym, theme].every(Object.isFrozen)) throw Error();
  ctx.fillStyle = theme.primary;
  ctx.fillRect(s.v, s.other, sim.width, sim.height);
}`;
const source = '<State name="B" initial={1}/><State name="v" initial={0}/><Slider bind="B"/>' +
  '<Preset label="预设" set={{B:3}}/><Formula expr="v={{v}}"/>' + opening + rods + '</Sim>';

let mounted: MountedHarness;
const find = <T extends Element = HTMLElement,>(selector: string) => mounted.container.querySelector<T>(selector)!;
const button = (name: string) => Array.from(mounted.container.querySelectorAll('button')).find(b => b.textContent === name)!;

afterEach(async () => {
  await mounted?.unmount();
  vi.restoreAllMocks();
  document.documentElement.style.removeProperty('--primary');
  delete document.documentElement.dataset.theme;
});

// Run the actual opaque-shell program with a deterministic RAF clock. VM strict scope models the inline module.
async function connect() {
  const iframe = find<HTMLIFrameElement>('iframe');
  const win = { postMessage: vi.fn() } as unknown as Window;
  Object.defineProperty(iframe, 'contentWindow', { value: win });
  const fillRect = vi.fn();
  const raw = { fillRect, reset: vi.fn(), fillStyle: '' };
  let next: ((now: number) => void) | undefined;
  let now = 0;
  let cost = 0;
  let clock = 0;
  const context = createContext({
    TextEncoder,
    performance: { now: () => clock += cost },
    requestAnimationFrame(fn: typeof next) {
      next = fn;
      return 1;
    },
    cancelAnimationFrame() { next = undefined; },
    document: {
      body: { style: {}, replaceChildren: vi.fn() },
      createElement: () => ({ style: {}, remove: vi.fn(), getContext: () => raw, addEventListener: vi.fn() }),
      head: {
        appendChild(el: { textContent: string }) {
          runInContext('(function(){"use strict";\n' + el.textContent + '\n})();', context);
        },
      },
    },
  }, { codeGeneration: { strings: false, wasm: false } });
  const mount = runInContext('globalThis.window = globalThis;\n' + SIM_SHELL + '\nmountSim', context);
  let nonce = '';
  let handle: (msg: unknown) => void;
  function receive(data: object, origin = 'null') {
    window.dispatchEvent(new MessageEvent('message', { source: win, origin, data: { type: SIM_CHANNEL, nonce, ...data } }));
  }
  const sent = vi.spyOn(win, 'postMessage').mockImplementation(msg => {
    if (msg.action === 'init') {
      nonce = msg.nonce;
      handle = mount(msg, receive);
    } else if (msg.nonce === nonce) handle(msg);
  });
  await act(async () => { iframe.dispatchEvent(new Event('load')); });
  async function frames(count: number, duration: number) {
    cost = duration;
    await act(async () => {
      for (let i = 0; i < count; i++) {
        const fn = next!;
        next = undefined;
        fn(now += 20);
      }
    });
  }
  return { raw, receive, frames, sent, running: () => !!next };
}

describe('MAN-258 MkxSimFrame', () => {
  it('reserves geometry, starts only on close, and falls back without disclosing code', async () => {
    mounted = await mountComponent(<MkxBlock source={opening + rods} streaming />);
    expect(find('iframe')).toBeNull();
    expect(find('.mkx-sim-surface').style.aspectRatio).toBe('320 / 180');
    expect(mounted.container.textContent).not.toContain('impulse');
    await mounted.rerender(<MkxBlock source={opening + rods + '</Sim>'} streaming />);
    expect(find('iframe').getAttribute('sandbox')).toBe('allow-scripts');
    expect(find('iframe').getAttribute('src')).toBe('/sandbox/micro-canvas');
    expect(find('.mkx-sim-surface').style.aspectRatio).toBe('320 / 180');
    for (const invalid of ['document', 'fetch(url)', 'x'.repeat(16385)]) {
      await mounted.rerender(<MkxBlock source={opening + invalid + '</Sim>'} fallback="两杆运动" />);
      expect(find('iframe')).toBeNull();
      expect(mounted.container.textContent).toBe('两杆运动');
    }
    await mounted.rerender(<MkxBlock source={source} visualMode="simple" fallback="两杆运动" />);
    expect(find('iframe')).toBeNull();
    expect(mounted.container.textContent).toBe('两杆运动');
  });

  it('integrates the two rods, synchronizes symbols, filters the channel and redraws a paused frame on theme changes', async () => {
    const store = createPageDocStateStore();
    const values = () => store.getSnapshot('rods').values;
    document.documentElement.style.setProperty('--primary', '#123456');
    mounted = await mountComponent(
      <PageDocStateProvider scopeId="rods" store={store}>
        <MathText text={'<SymVal id="v" fallback="待定" />'} />
        <MkxBlock source={source} />
      </PageDocStateProvider>,
    );
    const { raw, receive, frames, sent, running } = await connect();
    expect(raw.fillRect).toHaveBeenCalledWith(6, 0, 320, 180);
    expect(raw.fillStyle).toBe('#123456');
    expect(values()).toEqual({ v: 6, B: 1, moving: false, label: '静止' });
    await act(async () => {
      receive({ nonce: 'wrong', action: 'state', patch: { v: 99 } });
      receive({ action: 'state', patch: { v: 99 } }, 'https://example.com');
      receive({ action: 'state', patch: { v: {}, B: Infinity, other: true, constructor: 1 } });
    });
    expect(values().v).toBe(6);
    await frames(1, 10);
    expect(values()).toEqual({ v: 5.9, B: 1, moving: true, label: '感应' });
    expect(find('[data-sym-value]').textContent).toBe('5.9');
    expect(find('.mkx-Formula').textContent).toContain('5.9');
    await clickElement(button('暂停'));
    expect(running()).toBe(false);
    await setInputValue(find<HTMLInputElement>('input'), '2');
    expect(sent).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'state', patch: { B: 2 } }), '*');
    await clickElement(button('预设'));
    await clickElement(button('单步'));
    expect(values().v).toBeCloseTo(5.9 - 9 * 5.8 / 60);
    expect(running()).toBe(false);
    await act(async () => {
      document.documentElement.style.setProperty('--primary', '#abcdef');
      document.documentElement.dataset.theme = 'dark';
      await new Promise(resolve => setTimeout(resolve, 5));
    });
    expect(raw.fillStyle).toBe('#abcdef');
    await clickElement(button('重置'));
    expect(values().v).toBe(6);
    await clickElement(button('播放'));
    expect(running()).toBe(true);
  });

  it('pauses only after ten consecutive frames over 50ms and allows retry and reset', async () => {
    mounted = await mountComponent(<MkxBlock source={source} />);
    const { frames, running } = await connect();
    await frames(9, 51);
    await frames(1, 49);
    await frames(9, 60);
    await frames(1, 50);
    await frames(9, 51);
    expect(running()).toBe(true);
    await frames(1, 51);
    expect(running()).toBe(false);
    expect(find('[role=status]').textContent).toContain('已自动暂停');
    await clickElement(button('重试'));
    expect(running()).toBe(true);
    await frames(10, 60);
    await clickElement(button('重置'));
    expect(find('[role=status]')).toBeNull();
    expect(running()).toBe(false);
  });

  it('discards thrown details and offers a new frame on retry', async () => {
    const broken = rods.replace('s.v = 6;', 'throw Error("sensitive");');
    mounted = await mountComponent(<MkxBlock source={opening + broken + '</Sim>'} fallback="双杆" />);
    await connect();
    expect(find('iframe')).toBeNull();
    expect(mounted.container.textContent).toContain('双杆');
    expect(mounted.container.textContent).not.toContain('sensitive');
    await clickElement(button('重试'));
    expect(find('iframe')).toBeTruthy();
  });
});

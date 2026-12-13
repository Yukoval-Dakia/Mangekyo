import { createContext, runInContext } from 'node:vm';
import { act } from 'react';
import { vi } from 'vitest';
import { SIM_CHANNEL, SIM_SHELL } from '@mangekyo/presentation-runtime/mkx';

// Run the actual opaque-shell program with a deterministic RAF clock. VM strict scope models the inline module.
export async function connectSim(iframe: HTMLIFrameElement) {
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

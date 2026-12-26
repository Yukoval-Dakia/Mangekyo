import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

export interface MountedHarness {
  container: HTMLDivElement;
  rerender: (element: ReactElement) => Promise<void>;
  unmount: () => Promise<void>;
}

export const scoped = (view: MountedHarness) => ({ ...view, [Symbol.asyncDispose]: view.unmount });

export async function mountComponent(element: ReactElement, turns = 0): Promise<MountedHarness> {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement('div');
  document.body.appendChild(container);
  let root: Root | null = null;

  await act(async () => {
    root = createRoot(container);
    root.render(element);
  });
  if (turns) await flushMicrotasks(turns);

  return {
    container,
    async rerender(nextElement: ReactElement) {
      await act(async () => {
        root?.render(nextElement);
      });
    },
    async unmount() {
      await act(async () => {
        root?.unmount();
      });
      container.remove();
      root = null;
    },
  };
}

export const buttonContaining = (root: ParentNode, text: string, selector = 'button') =>
  [...root.querySelectorAll<HTMLButtonElement>(selector)].find(b => b.textContent?.includes(text));

export async function clickElement(el: Element, turns = 0): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  if (turns) await flushMicrotasks(turns);
}

export async function setInputValue(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
): Promise<void> {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  await act(async () => {
    descriptor?.set?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

export async function pressKey(
  target: EventTarget,
  key: string,
  init: KeyboardEventInit = {},
): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
    target.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true, ...init }));
  });
}

export async function flushMicrotasks(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

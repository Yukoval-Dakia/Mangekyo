// @vitest-environment happy-dom
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { clickElement, mountComponent } from './dom-harness.ts';

function Counter() {
  const [n, setN] = useState(0);
  return <button type="button" onClick={() => setN(v => v + 1)}>count:{n}</button>;
}

describe('dom-harness smoke', () => {
  it('mounts and handles real DOM click events in happy-dom', async () => {
    const view = await mountComponent(<Counter />);
    const btn = view.container.querySelector('button')!;
    expect(btn.textContent).toBe('count:0');
    await clickElement(btn);
    expect(btn.textContent).toBe('count:1');
    await view.unmount();
  });
});

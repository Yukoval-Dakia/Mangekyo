// @vitest-environment happy-dom
import { StrictMode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { mountComponent } from './__tests__/dom-harness.ts';
import { useConversation } from './conversation.ts';

function Chat({ id, active = true }: { id: string; active?: boolean }) {
  useConversation('companion', active, {
    id, caseId: 'companion', status: 'pending', currentTurnId: id + '-turn', turns: [],
  });
  return null;
}

afterEach(() => { vi.unstubAllGlobals(); });

it('abandons only the outgoing turn on session switch, pagehide and leaving the companion', async () => {
  const exits: [string, RequestInit][] = [];
  vi.stubGlobal('EventSource', class extends EventTarget { close() {} });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/abandon')) exits.push([url, init]);
    return Response.json({});
  });
  const render = (id: string, active = true) => <StrictMode><Chat key={id} id={id} active={active} /></StrictMode>;
  const page = await mountComponent(render('a'));
  try {
    expect(exits).toHaveLength(0);
    await page.rerender(render('b'));
    expect(exits).toHaveLength(1);
    window.dispatchEvent(new Event('pagehide'));
    expect(exits).toHaveLength(2);
    window.dispatchEvent(new Event('pageshow'));
    await page.rerender(render('b', false));
    expect(exits).toHaveLength(3);
    expect(exits).toEqual(['a', 'b', 'b'].map(id => [
      `/api/sessions/${id}/abandon`,
      expect.objectContaining({ method: 'POST', keepalive: true, body: JSON.stringify({ turnId: id + '-turn' }) }),
    ]));
  } finally {
    await page.unmount();
  }
});

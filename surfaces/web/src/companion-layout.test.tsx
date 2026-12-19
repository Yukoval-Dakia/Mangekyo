// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mountComponent, scoped } from './__tests__/dom-harness.ts';
import * as transport from './api.ts';
import { Companion } from './companion.tsx';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it('MAN-576 对话区收口在容器作用域内，最近对话保留并位于主栏之后', async () => {
  vi.spyOn(transport, 'api').mockResolvedValue({});
  const chats = {
    data: [{ id: 'c1', title: '旧对话', caseId: 'companion' }],
    error: false,
    reload: vi.fn(),
  };
  await using view = scoped(await mountComponent(
    <Companion chats={chats} settings={undefined} onNavigate={vi.fn()} />,
  ));
  const scope = view.container.querySelector('.chat-layout-scope');
  expect(scope).toBeTruthy();
  const layout = scope!.querySelector(':scope > .chat-layout');
  expect(layout).toBeTruthy();
  expect(layout!.children[0]?.classList.contains('personal-chat')).toBe(true);
  const history = layout!.querySelector(':scope > aside.chat-history') as HTMLElement | null;
  expect(history).toBeTruthy();
  expect(history!.hidden).toBe(false);
  expect(history!.querySelector('a[href="/companion?session=c1"]')).toBeTruthy();
});

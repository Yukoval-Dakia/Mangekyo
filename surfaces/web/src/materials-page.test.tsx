// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from './__tests__/dom-harness';
import { MaterialsPage } from './materials-page';

vi.mock('./textbook/StudioTextbooks', () => ({ default: () => null }));
vi.mock('./organizer', () => ({ Organizer: () => null }));

afterEach(() => {
  history.replaceState(null, '', '/materials');
});

it.each(['intake', 'originals'])('MAN-314 /materials?tab=%s 直接打开交入原件，前进后退时同步展开状态', async tab => {
  const href = `/materials?tab=${tab}`;
  history.replaceState(null, '', href);
  const onCapture = vi.fn();
  const navigateTo = vi.fn();
  const view = await mountComponent(<MaterialsPage materials={[]} onNavigate={navigateTo} onCaptureMaterial={onCapture} />);
  const assertOriginals = (expanded: boolean) => {
    expect(view.container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain('教材与笔记');
    const panel = view.container.querySelector('[role="tabpanel"][aria-label="教材与笔记"]');
    const toggle = [...panel!.querySelectorAll('button')].find(button => button.textContent?.includes('原件与笔记'));
    expect(toggle?.getAttribute('aria-expanded')).toBe(String(expanded));
    const region = document.getElementById(toggle!.getAttribute('aria-controls')!);
    expect(region?.getAttribute('aria-labelledby')).toBe(toggle!.id);
    expect(Boolean(region?.querySelector('[aria-label="已交入原件"]'))).toBe(expanded);
  };
  const navigate = async (url: string) => {
    await act(async () => {
      history.replaceState(null, '', url);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
  };
  try {
    assertOriginals(true);
    const entries = [...view.container.querySelectorAll('button')].filter(button => button.textContent === '交入材料');
    expect(entries).toHaveLength(1);
    await clickElement(entries[0]!);
    expect(onCapture).toHaveBeenCalledOnce();
    expect(navigateTo).not.toHaveBeenCalled();
    await navigate('/materials?tab=textbooks');
    assertOriginals(false);
    await navigate(href);
    assertOriginals(true);
  } finally {
    await view.unmount();
  }
});

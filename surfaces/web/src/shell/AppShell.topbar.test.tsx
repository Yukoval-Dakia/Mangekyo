// @vitest-environment happy-dom
import { afterEach, expect, it } from 'vitest';
import { mountComponent, type MountedHarness } from '../__tests__/dom-harness';
import { AppShell } from './AppShell';

const noop = () => {}, chats = { data: [], error: false, reload: noop };
let view: MountedHarness | undefined;
afterEach(async () => { await view?.unmount(); view = undefined; });
const mount = (route: string, active: string, breadcrumb: string[], running = false) => mountComponent(
  <AppShell route={route} active={active} breadcrumb={breadcrumb} settings={undefined} chats={chats}
    materials={[]} onNavigate={noop} onOpenSettings={noop} onSavedMaterial={noop} running={running}>x</AppShell>,
);

it('两级路由拆分可访问返回入口与独立文本节点并保留全部顶栏操作', async () => {
  view = await mount('/studio-critique', '/materials', ['材料', '精修工作室'], true);
  const nav = view.container.querySelector<HTMLElement>('nav.breadcrumb')!;
  const parent = nav.querySelector<HTMLAnchorElement>('a.breadcrumb-parent')!;
  expect(nav.dataset.hasParent).toBe('true');
  expect(parent.getAttribute('href')).toBe('/materials');
  expect(parent.getAttribute('aria-label')).toBe('返回材料');
  expect(nav.querySelector('.breadcrumb-current .breadcrumb-label')?.textContent).toBe('精修工作室');
  expect(nav.querySelector('.breadcrumb-sep')?.getAttribute('aria-hidden')).toBe('true');
  for (const s of ['.top-support', '.top-mobile-search', '.top-mobile-theme', '.top-ai-dot .m3-breathe',
    '.drawer-switch', '.top-settings-button']) expect(view.container.querySelector(s)).not.toBeNull();
});

it('专注答卷返回入口具备可访问名称与截断文本，单级路由无上级链接', async () => {
  view = await mount('/papers/01ARZ3NDEKTSV4RRFFQ69G5FAV', '/materials', ['材料', '试卷']);
  const back = view.container.querySelector<HTMLAnchorElement>('a.focus-back')!;
  expect(back.getAttribute('href')).toBe('/materials?tab=papers');
  expect(back.getAttribute('aria-label')).toBe('返回材料');
  expect(back.querySelector('.focus-back-label')?.textContent).toBe('返回材料');
  await view.unmount(); view = await mount('/today', '/today', ['今天']);
  expect(view.container.querySelector('a.breadcrumb-parent, .breadcrumb-sep')).toBeNull();
});

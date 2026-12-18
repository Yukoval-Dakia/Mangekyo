// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, type MountedHarness } from '../__tests__/dom-harness';
import { QuietFeynmanInvite } from '../feynman-ui';
import { cloudAudioPlayer } from '../shared/cloud-tts';
import { AppShell } from './AppShell';

const noop = () => {};
const shell = (children?: ReactNode) => (
  <AppShell route="/me" active="/me" breadcrumb={['我']} settings={undefined} chats={{ data: [], error: false, reload: noop }}
    materials={[]} onNavigate={noop} onOpenSettings={noop} onSavedMaterial={noop} running={false}>
    {children}
  </AppShell>
);
let view: MountedHarness | undefined;
const find = (selector: string) => view!.container.querySelector<HTMLElement>(selector)!;
const open = () => clickElement(find('.app-top-bar .top-support'));
const json = (body: unknown) => new Response(JSON.stringify(body));
const support = '/api/care/support';
const pause = '/api/care/pause';

afterEach(async () => {
  await view?.unmount();
  view = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(['在线', '断网', '请求未返回'])('MAN-117 %s时同一次点击就能看到本地指引', async mode => {
  const fetcher = vi.fn(async (path: string) => {
    if (mode === '断网') throw new TypeError('offline');
    if (path !== support) return json({});
    if (mode === '请求未返回') return new Promise<Response>(() => {});
    return json({ card: { title: '不可信的远端文案', safetyQuestion: '快捷键' }, pause: { active: false } });
  });
  vi.stubGlobal('fetch', fetcher);
  view = await mountComponent(shell());
  fetcher.mockClear();
  act(() => find('.top-support').click());
  const dialog = find('dialog[open]');
  expect(dialog.textContent).toMatch(/眼前安全吗？.*离开.*当地紧急服务.*信任的人.*陪在你身边.*当地支持/);
  expect(dialog.textContent).toMatch(/不作心理诊断.*不建立永久高危档案.*未经你同意自动联系家长、老师或其他人/);
  expect(dialog.textContent).not.toMatch(/快捷键|量表|自测|⌘|远端文案|(?:\d[ ()+-]*){3,}/);
  expect(dialog.querySelector('table,kbd,form,input,textarea,select,[role="alert"],.error-text,a[href^="tel:"]')).toBeNull();
  expect(dialog.querySelectorAll('footer button')).toHaveLength(1);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([support]);
  if (mode === '断网') {
    await clickElement(find('footer button'));
    expect(find('footer [role="status"]').textContent).toContain('暂时没能确认');
    expect(find('[data-calm-deescalate]')).toBeNull();
    expect(find('dialog[open] p')).toBeTruthy();
  }
});

function serveCare() {
  let active = false;
  const posts: string[] = [];
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (path === support) return json({ pause: { active } });
    if (path === '/api/strategic/alignment') return json({ campaignArc: { phase: 'steady' } });
    if (init?.method !== 'POST') return json({});
    posts.push(path);
    active = path === pause;
    return json(active ? { active } : { pause: { active } });
  });
  return { posts, trigger() { active = true; } };
}

it('暂停与两处一键恢复都按服务端回执同步，提示没有倒计时或追赶要求', async () => {
  const { posts } = serveCare();
  view = await mountComponent(shell());
  await open();
  const action = () => clickElement(find('dialog footer button'));
  const calm = () => find('.product-shell').getAttribute('data-calm-deescalate');
  await action();
  expect(calm()).toBe('true');
  await action();
  expect(calm()).toBeNull();
  expect(find('.care-pause-notice')).toBeNull();
  await action();
  await clickElement(find('dialog [aria-label="关闭"]'));
  const notice = find('.care-pause-notice');
  expect(notice.querySelectorAll('button')).toHaveLength(1);
  await clickElement(notice.querySelector('button')!);
  expect(calm()).toBeNull();
  expect(find('.care-pause-notice')).toBeNull();
  expect(posts).toEqual([pause, pause + '/resume', pause, pause + '/resume']);
});

it('暂停立即收起已展示的练习邀请并阻断缓存语音，恢复后可重新邀请', async () => {
  serveCare();
  view = await mountComponent(shell(<QuietFeynmanInvite title="动量" source="textbook" />));
  const invite = '[data-feynman-invite]';
  expect(find(invite)).toBeTruthy();
  await open();
  await clickElement(find('dialog footer button'));
  expect(find(invite)).toBeNull();
  const onEnded = vi.fn();
  expect(await cloudAudioPlayer.play('动量', { onEnded })).toMatchObject({ ok: false, reason: 'aborted' });
  expect(onEnded).toHaveBeenCalledWith(false);
  await clickElement(find('dialog footer button'));
  expect(find(invite)).toBeTruthy();
});

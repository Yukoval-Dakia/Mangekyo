// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, pressKey, type MountedHarness } from '../__tests__/dom-harness';
import { QuietFeynmanInvite } from '../feynman-ui';
import { cloudAudioPlayer } from '../shared/cloud-tts';
import { AppShell } from './AppShell';
import { CompanionCorePane } from './DeskLens';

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
  expect(find('.top-support').textContent).toBe('需要帮助');
  fetcher.mockClear();
  act(() => find('.top-support').click());
  const dialog = find('dialog[open]');
  expect(dialog.querySelector('h2')?.textContent).toBe('需要帮助');
  expect(dialog.querySelectorAll('p')).toHaveLength(4);
  expect(dialog.textContent).toMatch(/眼前安全吗？.*离开.*当地紧急服务.*信任的人.*陪在你身边.*当地支持/);
  expect(dialog.textContent).toMatch(/不作心理诊断.*不建立永久高危档案.*未经你同意自动联系家长、老师或其他人/);
  expect(dialog.textContent).not.toMatch(/快捷键|量表|自测|⌘|远端文案|(?:\d[ ()+-]*){3,}/);
  expect(dialog.querySelector('table,kbd,form,input,textarea,select,[role="alert"],.error-text,a[href^="tel:"]')).toBeNull();
  expect(dialog.querySelectorAll('footer button')).toHaveLength(1);
  expect(find('footer button').textContent).toBe('先暂停学习提醒 24 小时');
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([support]);
  if (mode === '断网') {
    await clickElement(find('footer button'));
    expect(find('footer [role="status"]').textContent).toContain('暂时没能确认');
    expect(find('[data-calm-deescalate]')).toBeNull();
    expect(find('dialog[open] p')).toBeTruthy();
  }
});

it('⌘/、侧栏与需要帮助只打开各自的弹窗', async () => {
  const fetcher = vi.fn(async () => json({ pause: { active: false } }));
  vi.stubGlobal('fetch', fetcher);
  view = await mountComponent(shell());
  fetcher.mockClear();
  await pressKey(window, '/', { metaKey: true });
  const shortcuts = find('dialog[open]');
  expect(shortcuts.textContent).toMatch(/快捷键速查.*⌘K.*⌘\//);
  expect(shortcuts.textContent).not.toMatch(/需要帮助|眼前安全|暂停|危机|紧急服务/);
  expect(fetcher).not.toHaveBeenCalled();
  await pressKey(window, '/', { ctrlKey: true });
  expect(find('dialog')).toBeNull();
  await open();
  await pressKey(window, '/', { metaKey: true });
  expect(find('dialog').textContent).toBe(shortcuts.textContent);
  expect(view.container.querySelectorAll('dialog[open]')).toHaveLength(1);
  await pressKey(window, 'Escape');
  await clickElement(find('[aria-label="快捷键速查"]'));
  expect(find('dialog').textContent).toBe(shortcuts.textContent);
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
  expect(find('dialog footer button').textContent).toBe('我现在好些了，恢复学习节奏');
  await action();
  expect(calm()).toBeNull();
  expect(find('.care-pause-notice')).toBeNull();
  await action();
  await clickElement(find('dialog [aria-label="关闭"]'));
  const notice = find('.care-pause-notice');
  expect(notice.textContent).toBe('提醒已暂停，安心歇一歇。恢复学习节奏');
  expect(notice.querySelectorAll('button')).toHaveLength(1);
  await clickElement(notice.querySelector('button')!);
  expect(calm()).toBeNull();
  expect(find('.care-pause-notice')).toBeNull();
  expect(posts).toEqual([pause, pause + '/resume', pause, pause + '/resume']);
});

it('新 D10 回合复核暂停，重看已恢复的历史对话不会重启暂停', async () => {
  const server = serveCare();
  view = await mountComponent(shell());
  const conversation = <CompanionCorePane mode="page" active={false} settings={undefined} initial={{
    id: 'conversation', caseId: 'companion', status: 'ready',
    turns: [{
      turnId: 'turn', action: 'companion_reply', carePause: { triggered: true }, message: '安全支持',
      rationale: '', reads: [], evidenceIds: [], model: '',
    }],
  }} />;
  server.trigger();
  await view.rerender(shell(conversation));
  expect(find('[data-calm-deescalate="true"]')).toBeTruthy();
  await clickElement(find('.care-pause-notice button'));
  await view.rerender(shell());
  await view.rerender(shell(conversation));
  expect(find('[data-calm-deescalate]')).toBeNull();
  expect(server.posts).toEqual([pause + '/resume']);
});

it('暂停到期时自动退出静谧态，不主动发送恢复命令', async () => {
  vi.useFakeTimers();
  const end = Date.now() + 60_000;
  const fetcher = vi.fn(async (path: string) =>
    json(path === support ? { pause: { active: Date.now() < end, expiresAt: new Date(end).toISOString() } } : {}));
  vi.stubGlobal('fetch', fetcher);
  view = await mountComponent(shell());
  expect(find('[data-calm-deescalate="true"]')).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(find('[data-calm-deescalate]')).toBeNull();
  expect(fetcher.mock.calls.some(([url]) => url.startsWith(pause))).toBe(false);
});

it('延迟返回的已到期暂停响应会立即清除静谧态', async () => {
  vi.useFakeTimers();
  const end = Date.now() + 5_000;
  let resolveSupport!: (response: Response) => void;
  const fetcher = vi.fn(async (path: string) => {
    if (path !== support) return json({});
    return new Promise<Response>(resolve => { resolveSupport = resolve; });
  });
  vi.stubGlobal('fetch', fetcher);
  view = await mountComponent(shell());
  await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
  await act(async () => {
    resolveSupport(json({ pause: { active: true, expiresAt: new Date(end).toISOString() } }));
    await Promise.resolve();
  });
  expect(find('[data-calm-deescalate]')).toBeNull();
  expect(find('.care-pause-notice')).toBeNull();
  expect(fetcher.mock.calls.some(([url]) => url.startsWith(pause))).toBe(false);
});

it('客户端时钟超前且服务端仍返回同一已到期暂停时，最多复核一次不循环请求', async () => {
  vi.useFakeTimers();
  const expiredAt = new Date(Date.now() - 60_000).toISOString();
  const fetcher = vi.fn(async (path: string) =>
    json(path === support ? { pause: { active: true, expiresAt: expiredAt } } : {}));
  vi.stubGlobal('fetch', fetcher);
  view = await mountComponent(shell());
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(find('[data-calm-deescalate]')).toBeNull();
  expect(fetcher.mock.calls.filter(([url]) => url === support)).toHaveLength(2);
});

it('恢复请求超时时保留原状态和指引，可以稍后重试', async () => {
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (path === pause + '/resume') {
      return new Promise<Response>((_, reject) => {
        init!.signal!.addEventListener('abort', () => reject(new Error('timeout')));
      });
    }
    return json({ pause: { active: true } });
  });
  view = await mountComponent(shell());
  await open();
  await clickElement(find('dialog footer button'));
  expect(timeout).toHaveBeenCalledWith(8000);
  expect(find('dialog footer button').hasAttribute('disabled')).toBe(true);
  await act(async () => controller.abort());
  expect(find('dialog footer [role="status"]').textContent).toContain('暂时没能确认');
  expect(find('dialog footer button').hasAttribute('disabled')).toBe(false);
  expect(find('dialog p').textContent).toContain('眼前安全吗');
  expect(find('[data-calm-deescalate="true"]')).toBeTruthy();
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

it('命令菜单的固定入口可直接打开离线支持', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
  view = await mountComponent(shell());
  await pressKey(window, 'k', { metaKey: true });
  const button = find('.cmd-palette-help button');
  expect(button.textContent).toBe('需要帮助');
  await clickElement(button);
  expect(find('.cmd-palette')).toBeNull();
  expect(find('dialog[open] h2').textContent).toBe('需要帮助');
});

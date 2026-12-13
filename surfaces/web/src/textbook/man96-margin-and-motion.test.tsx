// @vitest-environment happy-dom
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import { MicroCanvasFrame } from '../presentation/MicroCanvasFrame.tsx';
import { ElasticBlockChrome, TextbookZoomProvider, type ElasticBlockView } from './ElasticTextbookWidgets.tsx';

const styles = readFileSync('surfaces/web/src/textbook/textbook-elastic.css', 'utf8');

const block: ElasticBlockView = {
  blockId: 'b/1', parentId: null, outlineIndex: 1, depth: 'expanded', layer: 'skill_scaffold',
  rethickenedByClock: false, tripwireMaskCount: 0, collapsedInvariantLine: '先取系统',
  inlineMeta: {
    thoughtPin: '内力成对抵消',
    physicalPageRef: { bookTitle: '力学', pageLabel: '42', formatted: '力学 · p.42' },
    faultInhibitionAnchor: { trigger: '碰撞', trap: '遗漏外力', check: '先画边界' },
  },
  personalSediments: [{ kind: 'mistake', text: '我的错因', date: '昨天', sourceLabel: '笔记' }],
};

it('正文和个人真迹保留在主栏，图钉、易错提醒和出处共用可回落的页边批注', async () => {
  const { container, unmount } = await mountComponent(
    <TextbookZoomProvider value={{ zoomLevel: 0, pageId: 'p/1' }}>
      <ElasticBlockChrome block={block} sourceLink={<a href="/original">原件</a>}>完整推导</ElasticBlockChrome>
    </TextbookZoomProvider>,
  );
  const main = container.querySelector('.tb-elastic-main')!;
  const notes = container.querySelector('aside[aria-label="页边批注"]')!;
  expect(main.textContent).toContain('完整推导');
  expect(main.querySelector('.tb-sediments')?.textContent).toContain('我的错因');
  expect(main.querySelector('.tb-elastic-anchor')).toBeNull();
  expect(notes.textContent).toContain('内力成对抵消');
  expect(notes.textContent).toContain('力学 · p.42');
  expect(notes.querySelector('.tb-elastic-anchor')?.textContent).toContain('先画边界');
  expect(notes.querySelector('a[href="/original"]')).toBeTruthy();
  expect(notes.querySelector('a[href="/materials/records/p%2F1?block=b%2F1"]')).toBeTruthy();
  const [inline, wide] = styles.split('@container reading (min-width: 900px)');
  expect(inline).toMatch(/\.tb-margin-notes\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
  expect(inline).toContain('overflow-wrap: anywhere');
  expect(styles).not.toContain('.tb-reading-layout:has(.tb-margin-notes)');
  expect(wide).toContain('clamp(210px, 22cqi, 240px)');
  expect(wide).toMatch(/\.tb-margin-notes\s*\{[^}]*grid-column: 2/);
  await unmount();
});

it('收薄与展开不丢失不变量或重复提醒，普通段不预留空边栏', async () => {
  const view = await mountComponent(<ElasticBlockChrome block={{ ...block, depth: 'collapsed' }}>推导</ElasticBlockChrome>);
  expect(view.container.querySelector('.tb-elastic-invariant')?.textContent).toBe('先取系统');
  expect(view.container.querySelectorAll('.tb-margin-notes .tb-elastic-anchor')).toHaveLength(1);
  await clickElement(view.container.querySelector('button')!);
  expect(view.container.querySelector('.tb-elastic-main')?.textContent).toContain('推导');
  expect(view.container.querySelectorAll('.tb-margin-notes .tb-elastic-anchor')).toHaveLength(1);
  await view.rerender(<ElasticBlockChrome block={{ ...block, inlineMeta: {} }}>正文</ElasticBlockChrome>);
  expect(view.container.querySelector('aside')).toBeNull();
  await view.unmount();
});

it('沙箱挂载和主题切换只发送白名单令牌，弹簧动效尊重减少动态效果设置', async ({ onTestFinished }) => {
  const root = document.documentElement;
  const oldStyle = root.style.cssText;
  const oldTheme = root.dataset.theme;
  const spring = 'cubic-bezier(0.42, 1.67, 0.21, 0.90)';
  root.style.setProperty('--motion-expressive-spatial-fast', spring);
  root.style.setProperty('--dur-expressive-spatial-fast', '350ms');
  root.style.setProperty('--on-surface', '#222');
  root.style.setProperty('--private-token', 'private');
  root.dataset.theme = 'light';
  const bridge = { getState: () => ({}), setState: vi.fn(), submit: vi.fn() };
  const node = { kind: 'micro_canvas' as const, id: 'demo', label: '画布', markup: '<svg></svg>', fallback: '图解' };
  const view = await mountComponent(<MicroCanvasFrame node={node} bridge={bridge} />);
  onTestFinished(async () => {
    await view.unmount();
    root.style.cssText = oldStyle;
    if (oldTheme) root.dataset.theme = oldTheme;
    else delete root.dataset.theme;
  });
  const postMessage = vi.fn();
  const source = { postMessage } as unknown as Window;
  Object.defineProperty(view.container.querySelector('iframe'), 'contentWindow', { value: source, configurable: true });
  await act(async () => {
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'mangekyo:shell-ready' }, origin: 'null', source }));
  });
  const mount = postMessage.mock.calls[0]![0];
  expect(mount).toMatchObject({
    type: 'mangekyo:mount', theme: 'light', tokens: {
      '--on-surface': '#222', '--motion-expressive-spatial-fast': spring, '--dur-expressive-spatial-fast': '350ms',
    },
  });
  expect(mount.tokens).not.toHaveProperty('--private-token');
  expect(mount.baseCss).toContain('var(--motion-expressive-spatial-fast');
  expect(mount.baseCss).toContain('transform var(--mk-pop)');
  expect(mount.baseCss).toContain('@media (prefers-reduced-motion: reduce)');
  root.style.setProperty('--on-surface', '#eee');
  root.dataset.theme = 'dark';
  await vi.waitFor(() => expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'mangekyo:theme', nonce: mount.nonce, theme: 'dark', tokens: expect.objectContaining({ '--on-surface': '#eee' }),
  }), '*'));
});

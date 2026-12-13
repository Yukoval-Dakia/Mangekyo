// @vitest-environment happy-dom
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import { MicroCanvasFrame } from '../presentation/MicroCanvasFrame.tsx';
import { BodyView } from './blocks.tsx';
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

it('MAN-310 keeps personal notes first and moves author notes inline at 390px', async ({ onTestFinished }) => {
  const media = window.matchMedia('(min-width: 1180px)');
  let width = 1180;
  Object.defineProperty(media, 'matches', { get: () => width >= 1180 });
  const spy = vi.spyOn(window, 'matchMedia').mockReturnValue(media);
  onTestFinished(() => spy.mockRestore());
  const view = await mountComponent(
    <ElasticBlockChrome block={block}>
      <BodyView body={{ kind: 'text', text: '取系统:note[两球整体]。:note[不计摩擦]' }} />
    </ElasticBlockChrome>,
  );
  onTestFinished(view.unmount);
  const find = (q: string) => view.container.querySelector<HTMLElement>(q)!;
  expect(find('.tb-margin-notes').textContent).toContain('内力成对抵消');
  expect(find('.tb-author-notes').textContent).toContain('作者边注 2 不计摩擦');
  expect(find('.mk-note-ref').getAttribute('aria-describedby')).toBe(find('.tb-author-notes [role="note"]').id);
  width = 390;
  await act(async () => { media.dispatchEvent(new Event('change')); });
  expect(find('.tb-author-notes')).toBeNull();
  const toggle = find('button.mk-note-toggle');
  expect(toggle.tabIndex).toBe(0);
  expect(toggle.getAttribute('aria-controls')).toBe(find('.mk-note').id);
  await clickElement(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(find('.mk-note').dataset.open).toBe('true');
  const css = readFileSync('surfaces/web/src/textbook/textbook.css', 'utf8');
  expect(css).toContain('min-width: 1180px');
  expect(css).toMatch(/\.tb-annotated\s*\{[^}]*minmax\(0, 1fr\)[^}]*overflow-wrap: anywhere/);
  expect(css).toMatch(/:has\(> \.tb-margin-notes\) \.tb-annotated > \*[^}]*grid-column: 1 \/ -1/);
  expect(css).toContain('width: min(100%, 1040px)');
});

it('MAN-310 maps both themes to legible ink and highlighter colors, including manual highlights', () => {
  const styles = readFileSync('surfaces/web/src/styles/primitives.css', 'utf8');
  const tokens = readFileSync('surfaces/web/src/styles/tokens.css', 'utf8');
  const themes = tokens.split('[data-theme="dark"]');
  expect(themes).toHaveLength(2);
  for (const theme of themes) {
    const luminance = (key: string) => {
      const hex = new RegExp('--' + key + ': #([a-f0-9]{6})', 'i').exec(theme)![1]!;
      const [r, g, b] = hex.match(/../g)!.map(pair => {
        const channel = parseInt(pair, 16) / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const contrast = (a: string, b: string) => {
      const values = [luminance(a), luminance(b)];
      return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
    };
    for (const [tone, color] of Object.entries({ primary: 'sage', accent: 'sky', warn: 'coral' })) {
      expect(theme).toContain('--ink-' + tone + ': var(--ink-' + color + ')');
      expect(contrast('ink-' + color, 'surface')).toBeGreaterThanOrEqual(4.5);
    }
    for (const [name, color] of Object.entries({ yellow: 'amber', green: 'sage', blue: 'sky', pink: 'coral' })) {
      expect(styles).toContain('mark[data-hl="' + name + '"] { background: var(--hl-' + color + ')');
      expect(contrast('hl-' + color, 'on-surface')).toBeGreaterThanOrEqual(7);
    }
  }
  expect(styles).toContain('box-decoration-break: clone');
  expect(styles).toMatch(/@media print\s*\{\s*mark\.mk-hl[^}]*text-decoration: underline/);
});

it('MAN-318 keeps 390px headings, focused controls and the last row clear of the fixed capture button', () => {
  const shell = readFileSync('surfaces/web/src/styles/shell.css', 'utf8').split('@media (max-width: 599px) {')[1]!;
  const book = readFileSync('surfaces/web/src/textbook/textbook.css', 'utf8').split('@media (max-width: 599px) {')[1]!;
  const layout = readFileSync('surfaces/web/src/textbook/reading-orbit.css', 'utf8');
  const width = 390;
  const inset = Number(shell.match(/\.mobile-capture-fab\s*\{[^}]*right: (\d+)px/)?.[1]);
  const size = Number(shell.match(/--capture-fab-size: (\d+)px/)?.[1]);
  const gutter = Number(layout.match(/flex-direction: column;[^}]*padding: \d+px (\d+)px/)?.[1]);
  const clearance = Number(book.match(/padding-inline-end: calc\(var\(--capture-fab-size\) \+ (\d+)px\)/)?.[1]);
  expect(shell).toContain('width: var(--capture-fab-size)');
  expect(shell).toContain('height: var(--capture-fab-size)');
  expect(shell).toContain('bottom: var(--capture-fab-bottom)');
  expect(shell).toContain('--capture-clearance: calc(var(--capture-fab-bottom) + var(--capture-fab-size) + 18px)');
  expect(shell).toContain('.page-body { padding: 16px 16px var(--capture-clearance)');
  expect(book).toMatch(/:is\(h1, h2, h3, h4, .tb-callout-head\)\s*\{[^}]*overflow-wrap: anywhere/);
  expect(book).toContain('scroll-margin-block-end: var(--capture-clearance');
  expect(width - gutter - size - clearance).toBeLessThan(width - inset - size);
  expect(width - 2 * gutter - size - clearance).toBeGreaterThan(250);
});

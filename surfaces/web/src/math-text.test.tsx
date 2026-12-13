// @vitest-environment happy-dom
import { afterEach, expect, it } from 'vitest';
import { clickElement, mountComponent, type MountedHarness } from './__tests__/dom-harness.ts';
import MathText from './math-text.tsx';
import { BlockTree, BodyView } from './textbook/blocks.tsx';
import type { Page } from './textbook/contract.ts';
import { TextbookZoomProvider } from './textbook/ElasticTextbookWidgets.tsx';
import { tocEntryText } from './textbook/outline.ts';

const id = 'E2121E3B16792DA5FD5CCD30BF';
const path = '/materials/records/' + id;
const other = '/materials/records/01J123456789ABCDEFGHJKMNPQ';
let mounted: MountedHarness;
const originalUrl = location.href;
afterEach(async () => {
  await mounted?.unmount();
  history.replaceState(null, '', originalUrl);
});

it('MAN-318 links old chapter prose and list items by concept name or friendly fallback', async () => {
  const page: Page = {
    id: 'book', rev: 1, title: '圆的面积',
    blocks: [
      { id: 'intro', parentId: null, body: { kind: 'text', text: '概念页：' + path } },
      { id: 'list', parentId: null, body: { kind: 'list', order: 'bullet' } },
      { id: 'item', parentId: 'list', body: { kind: 'text', text: other } },
    ],
  };
  mounted = await mountComponent(
    <TextbookZoomProvider value={{ zoomLevel: 1, conceptTitles: new Map([[id, '半径']]) }}>
      <BlockTree page={page} editable={false} pinned={false} stage={() => undefined} />
    </TextbookZoomProvider>,
  );
  const root = mounted.container;
  const link = root.querySelector<HTMLAnchorElement>('#tb-intro .tb-text a')!;
  expect(link.textContent).toBe('半径');
  expect(link.getAttribute('href')).toBe(path);
  const item = root.querySelector('.tb-items .tb-text a')!;
  expect(item.textContent).toBe('查看关联材料');
  expect(item.getAttribute('href')).toBe(other);
  expect(root.textContent).not.toMatch(/\/materials\/records\/|[0-9A-HJKMNP-TV-Z]{26}/);
  expect(tocEntryText(page.blocks[0]!.body).title).toBe('概念页：关联材料');
  await clickElement(link);
  expect(location.pathname).toBe(path);
});

it('MAN-318 preserves code, math, authored links and non-textbook prose', async () => {
  const code = '`' + path + '`';
  const text = [
    '- ' + path + '，再看 ' + other, '', code, '', '```txt', path, '```', '', '~~~', path, '~~~', '',
    '$' + path + '$', '', '[保留标题](' + path + ')',
  ].join('\n');
  mounted = await mountComponent(<BodyView body={{ kind: 'text', text }} />);
  const root = mounted.container;
  expect([...root.querySelectorAll('a')].map(a => a.textContent)).toEqual(['查看关联材料', '查看关联材料', '保留标题']);
  expect(root.querySelectorAll('li a')).toHaveLength(2);
  expect([...root.querySelectorAll('code')].map(node => node.textContent?.trim())).toEqual([path, path, path]);
  expect(root.querySelector('.katex annotation')?.textContent).toBe(path);
  await mounted.rerender(<MathText text={path} />);
  expect(root.querySelector('a')).toBeNull();
  expect(root.textContent).toBe(path);
});

it('MAN-318 preserves query params and hash fragments when rewriting bare material paths', async () => {
  const withQuery = `${path}?block=L_1#sec-2`;
  const withMechanism = `${other}?block=mechanism`;
  mounted = await mountComponent(
    <TextbookZoomProvider value={{ zoomLevel: 1, conceptTitles: new Map([[id, '半径']]) }}>
      <BodyView body={{ kind: 'text', text: `见 ${withQuery}，以及 ${withMechanism}。` }} />
    </TextbookZoomProvider>,
  );
  const links = [...mounted.container.querySelectorAll<HTMLAnchorElement>('a')];
  expect(links.map(a => a.textContent)).toEqual(['半径', '查看关联材料']);
  expect(links.map(a => a.getAttribute('href'))).toEqual([withQuery, withMechanism]);
  expect(mounted.container.textContent).toBe('见 半径，以及 查看关联材料。');
});

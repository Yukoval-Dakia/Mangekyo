import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { ReadingPassage } from './iqdb.tsx';

it('keeps math, surrounding prose and question navigation when highlighting a repeated quote', () => {
  const text = '前文 $x$ 引文，**再次引用文中的引文** 后文';
  const start = text.lastIndexOf('引文');
  const html = renderToStaticMarkup(createElement(ReadingPassage, {
    material: { id: 'm', kind: 'sharedMaterial', title: null, source: null,
      paragraphs: [{ number: 1, anchor: 'p1', text }],
      links: [{ itemId: 'q2', anchor: 'p1', label: '第2题', criterionRef: 'c' }] },
    highlight: { anchor: 'p1', span: [start, start + 2] },
  }));
  expect(html).toContain('前文');
  expect(html).toContain('class="katex"');
  expect(html).toContain('<strong>再次引用文中的<mark class="iqdb-passage-mark">引文</mark></strong> 后文');
  expect(html).toContain('data-open-question="q2"');
});

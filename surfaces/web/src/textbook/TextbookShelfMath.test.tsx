// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushMicrotasks, mountComponent, scoped } from '../__tests__/dom-harness';
import { ExamMinefieldPanel } from './ExamMinefieldPanel';
import StudioTextbooks from './StudioTextbooks';
import type { Page } from './contract';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const visibleMath = (root: Element) =>
  [...root.querySelectorAll('.katex-html')].map(el => el.textContent?.replace(/[\s\u200b]/g, '') ?? '');

const page = (title: string): Page => ({ id: 'page-1', rev: 2, title, blocks: [], minefield: {} });

async function mountShelf(pages: object[]) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/textbooks')) return Response.json({ pages });
    if (url.includes('/research/overnight-digest')) return Response.json({ outcomes: [] });
    if (url.includes('/jobs')) return Response.json({ jobs: [] });
    return Response.json({});
  }));
  const view = scoped(await mountComponent(<StudioTextbooks editor={false} />));
  await flushMicrotasks();
  return view;
}

it('MAN-588 书架标题、知识点与摘要排版公式，保留导航、未读与计数', async () => {
  const title = '数列 $a_n=S_n-S_{n-1}$ 与 $n=2$ 的性质';
  await using view = await mountShelf([{
    id: 'page-1', title, rev: 3, excerpt: '由 $a_n-a_{n-1}=d$ 可得', updateSource: 'mistakes',
    linkedConceptTitles: ['等差中项 $2a_n=a_{n-1}+a_{n+1}$', '预算 $100 与 $200', '残缺 $x_1'],
    linkedConceptCount: 5, blockCount: 6, interactiveCount: 2, form: 'full',
  }]);
  const card = view.container.querySelector<HTMLAnchorElement>('.tb-book-card')!;
  expect(card.tagName).toBe('A');
  expect(card.getAttribute('href')).toBe('/textbooks/page#textbook=page-1');
  expect(card.querySelectorAll('a, button, input, select, textarea, [role="button"], [tabindex]')).toHaveLength(0);
  expect(card.querySelector('[role="img"][aria-label="未读更新"]')).not.toBeNull();
  const titleEl = card.querySelector('.tb-book-title')!;
  expect(visibleMath(titleEl)).toEqual(['an=Sn−Sn−1', 'n=2']);
  const chips = [...card.querySelectorAll('.tb-book-concept-chip')];
  expect(visibleMath(chips[0]!)).toEqual(['2an=an−1+an+1']);
  expect(chips[1]!.textContent).toBe('预算 $100 与 $200');
  expect(visibleMath(chips[1]!)).toEqual([]);
  expect(chips[2]!.textContent).toBe('残缺 $x_1');
  expect(visibleMath(chips[2]!)).toEqual([]);
  expect(chips[3]!.textContent).toBe('+2');
  expect(visibleMath(card.querySelector('.tb-book-excerpt')!)).toEqual(['an−an−1=d']);
});

it('MAN-588 纯文本、金额、未闭合公式与长标题在书架与考前速览安全回落', async () => {
  const longTitle =
    '预算 $100 与 $200 的长期规划，含未闭合 $a_n=S_n 与很长的章节名称用于检查换行';
  await using shelf = await mountShelf([
    { id: 'page-1', title: longTitle, rev: 1, linkedConceptTitles: ['$100 预算'] },
  ]);
  const titleEl = shelf.container.querySelector('.tb-book-title')!;
  expect(visibleMath(titleEl)).toEqual([]);
  expect(titleEl.textContent).toBe(longTitle);
  const chip = shelf.container.querySelector('.tb-book-concept-chip')!;
  expect(visibleMath(chip)).toEqual([]);
  expect(chip.textContent).toBe('$100 预算');

  const mathTitle = '等比数列 $a_n=a_1q^{n-1}$ 与 $n=2$';
  await using panel = scoped(await mountComponent(<ExamMinefieldPanel page={page(mathTitle)} />));
  const heading = panel.container.querySelector('header strong')!;
  expect(visibleMath(heading)).toEqual(['an=a1qn−1', 'n=2']);
  expect(heading.textContent).toContain('考前速览 · ');
  expect(panel.container.querySelector('strong a, strong button')).toBeNull();

  await using plain = scoped(await mountComponent(<ExamMinefieldPanel page={page(longTitle)} />));
  const plainHeading = plain.container.querySelector('header strong')!;
  expect(visibleMath(plainHeading)).toEqual([]);
  expect(plainHeading.textContent).toBe(`考前速览 · ${longTitle}`);
});

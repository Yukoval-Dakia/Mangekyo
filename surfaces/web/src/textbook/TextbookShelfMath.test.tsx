// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, scoped } from '../__tests__/dom-harness';
import { ExamMinefieldPanel } from './ExamMinefieldPanel';
import { QuestionBankTab } from '../materials-v2/QuestionBankTab';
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

  await using minefield = scoped(await mountComponent(<ExamMinefieldPanel page={{
    id: 'p2', rev: 1, title: '函数', minefield: {}, blocks: [
      { id: 'b1', parentId: null, body: { kind: 'text', text: '这里不是易错点，请注意观察定义域' } },
      { id: 'b2', parentId: null, body: { kind: 'text', text: '> [!pitfall] 分母不能为零' } },
    ],
  }} />));
  const lists = [...minefield.container.querySelectorAll('ul')].map(ul => ul.textContent);
  expect(lists).toEqual([expect.stringContaining('这里不是易错点'), expect.stringContaining('分母不能为零')]);
});

it.each([
  ['same-code-diff-text', 409, { code: 'source_teaching_required', error: '任意不同提示' }, true],
  ['same-text-diff-code', 409, { code: 'question_revision_conflict', error: '题目来源未授权教学用途' }, false],
  ['unknown-no-code', 409, { error: '题目来源未授权教学用途' }, false],
] as const)('MAN-622 · 题库授权确认入口只认稳定错误码 (%s)', async (_name, status, payload, expectsConfirm) => {
  const puts: Array<Record<string, unknown>> = [];
  const q = {
    id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', rev: 2, title: '例题1',
    prompt: '求x', status: 'draft', teachingAuthorized: false,
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      puts.push(body);
      return body.includeSourceMaterial ? Response.json({ id: q.id, rev: 3 }) : Response.json(payload, { status });
    }
    if (url.includes('/iqdb/questions')) {
      return Response.json({ questions: [q], archetypeFolding: { clusters: [], unclusteredQuestionIds: [q.id] } });
    }
    return Response.json(url.includes('/review') ? [] : { materials: [], watermark: '0', tombstones: [] });
  }));
  await using view = scoped(await mountComponent(<QuestionBankTab />));
  await flushMicrotasks();
  const byText = (t: string) => [...view.container.querySelectorAll('button')].find(b => b.textContent?.includes(t));
  await clickElement(byText('允许用于出题与练习')!);
  await flushMicrotasks();
  const confirm = byText('确认同时开放来源原件');
  expect(Boolean(confirm)).toBe(expectsConfirm);
  if (confirm) await clickElement(confirm);
  await flushMicrotasks();
  expect(puts).toHaveLength(expectsConfirm ? 2 : 1);
  if (expectsConfirm) expect(puts[1]).toMatchObject({ includeSourceMaterial: true });
});

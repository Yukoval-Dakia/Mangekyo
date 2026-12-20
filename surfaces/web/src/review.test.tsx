// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, scoped } from './__tests__/dom-harness.ts';
import * as transport from './api.ts';
import * as deletion from './deletion-watermark.ts';
import { Mistakes, type ReviewEntry } from './review.tsx';

afterEach(() => vi.restoreAllMocks());

const sample: ReviewEntry[] = [
  {
    attemptId: 'att-1', paperId: 'p1', title: '力学卷', questionId: 'q-photo', prompt: '画受力图',
    answer: '照片作答', answerKind: 'photo', expected: '重力与支持力', explanation: null,
    correction: { completed: true, verdict: 'correct', correctedAnswer: '隐私改答内容' },
  },
  ...([
    ['att-2', '代数卷', 'q-null', '输字面 null', 'null', '42'],
    ['att-3', '代数卷', 'q-zero', '输数字零', '0', '1'],
    ['att-4', '几何卷', 'q-mix', '图文题', '先作辅助线', '证明全等'],
    ['att-5', '文本卷', 'q-lit', '字面照片作答', '照片作答', '42'],
  ] as const).map(([attemptId, title, questionId, prompt, answer, expected]) => ({
    attemptId, paperId: 'p1', title, questionId, prompt, answer, expected, explanation: null,
  })),
];

it('MAN-556 错题卡与保存的复习单区分纯照片作答并保留字面原答', async () => {
  vi.spyOn(deletion, 'observedDeletionWatermark').mockReturnValue('0');
  let savedBody: { title: string; text: string } | undefined;
  vi.spyOn(transport, 'api').mockImplementation((async (path, init) => {
    if (path === '/review') return sample;
    if (path === '/materials' && init?.method === 'POST') {
      savedBody = init.body as { title: string; text: string };
      return { id: 'mat-1' };
    }
    throw new Error(`unexpected api call: ${path}`);
  }) as typeof transport.api);
  const onNavigate = vi.fn();
  await using view = scoped(await mountComponent(<Mistakes onNavigate={onNavigate} />));
  await flushMicrotasks();
  const cards = [...view.container.querySelectorAll('article.review-item')];
  expect(cards).toHaveLength(5);
  ['照片作答', 'null', '0', '先作辅助线', '照片作答']
    .forEach((a, i) => expect(cards[i]!.textContent).toContain('原答　' + a));
  expect(cards[0]!.textContent).not.toMatch(/null|未作答/);
  const save = [...view.container.querySelectorAll('button')].find(b => b.textContent?.includes('保存复习单'));
  expect(save).toBeDefined();
  await clickElement(save!);
  await flushMicrotasks();
  for (const [q, a, exp] of [
    ['画受力图', '照片作答（未随附图片）', '重力与支持力'], ['输字面 null', 'null', '42'],
    ['输数字零', '0', '1'], ['图文题', '先作辅助线', '证明全等'], ['字面照片作答', '照片作答', '42'],
  ]) expect(savedBody?.text).toContain(`题目：${q}\n我的作答：${a}\n参考答案：${exp}`);
  expect(savedBody?.text).not.toMatch(/隐私改答内容|\/api\/materials\//);
  expect(onNavigate).toHaveBeenCalledWith('/companion?review=1&material=mat-1');
});

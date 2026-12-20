// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushMicrotasks, mountComponent, scoped } from './__tests__/dom-harness.ts';
import * as transport from './api.ts';
import PrintPaper from './print-paper.tsx';
import { stripChoiceOptionsSuffix } from './workbook-choices.tsx';

const PAPER_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAW';

afterEach(() => vi.restoreAllMocks());

function makeMixedSheet() {
  const shared = [{ title: '实验背景', pieces: [{ text: '某实验测得速度 $v=2t$。' }] }];
  return { revision: 3, title: '运动学小测', questions: [
    { id: 'q1_single', kind: 'exact', prompt: '下列哪项正确？\nA. $x=t$\nB. $x=t^2$',
      choice: { multiple: false, options: [{ label: 'A', text: '$x=t$' }, { label: 'B', text: '$x=t^2$' }] },
      sharedMaterials: shared, answers: ['SECRET_SINGLE_ANS'], explanation: 'SECRET_EXPLANATION' },
    { id: 'q2_multi', kind: 'rubric', prompt: '哪些陈述成立？\nA. 加速度恒定\nB. 速度随时间线性变化，且初速度为零',
      choice: { multiple: true, options: [
        { label: 'A', text: '加速度恒定' }, { label: 'B', text: '速度随时间线性变化，且初速度为零' },
      ] }, sharedMaterials: shared, rubric: 'SECRET_RUBRIC' },
    { id: 'q3_essay', kind: 'rubric', prompt: '请写出位移公式的推导过程。', rubric: 'SECRET_ESSAY_RUBRIC' },
    { id: 'q4_legacy', kind: 'exact', prompt: '旧题不含结构化选项：\nA. 甲\nB. 乙' },
    { id: 'q5_numeric', kind: 'numeric', prompt: '当 $t=3$ 时求速度。', unit: 'm/s', answer: 99999 },
  ] };
}

it('MAN-547 打印页区分单选多选、去重选项副本、隐藏内部键且不泄露答案', async () => {
  const sheet = makeMixedSheet();
  const calls: string[] = [];
  vi.spyOn(transport, 'api').mockImplementation((async (path, init) => {
    calls.push(path);
    if (path === `/papers/${PAPER_ID}/print`) return sheet;
    if (path === `/papers/${PAPER_ID}/presentation`) {
      const phase = (init?.body as { phase: string }).phase;
      return phase === 'permit' ? { permit: 'permit-ok' } : { recorded: true };
    }
    throw new Error(`unexpected api: ${path}`);
  }) as typeof transport.api);

  await using view = scoped(await mountComponent(<PrintPaper id={PAPER_ID} />));
  await flushMicrotasks(8);

  const main = view.container.querySelector('main.print-paper')!, text = main.textContent ?? '';
  expect([main.getAttribute('data-paper-id'), calls.includes(`/papers/${PAPER_ID}/presentation`)])
    .toEqual([PAPER_ID, true]);
  for (const expected of ['运动学小测', '完成第 1–2 题', '实验背景', '单位　m/s']) expect(text).toContain(expected);
  for (const hidden of [PAPER_ID, '卷号', ...sheet.questions.map(q => q.id)]) expect(text).not.toContain(hidden);
  expect(text).not.toMatch(/SECRET_|99999/);

  const section = (id: string) => view.container.querySelector(`section[data-question-id="${id}"]`)!;
  const q1 = section('q1_single'), q2 = section('q2_multi'), q4 = section('q4_legacy');
  expect([
    q1.id, q1.querySelector('h2')?.textContent?.includes('单选题'),
    q1.querySelector('.print-choices')?.getAttribute('data-choice-mode'),
    q1.querySelectorAll('.print-choice-mark--single').length,
    q1.querySelector('.print-choice-mark--multiple'), q1.querySelector('.answer-lines'),
    [...q1.querySelectorAll('.print-choice')].map(el => el.getAttribute('data-choice-label')),
    q1.querySelector('.formatted-reply')?.textContent, q1.querySelectorAll('.katex').length >= 2,
    q2.querySelector('h2')?.textContent?.includes('多选题'),
    q2.querySelector('.print-choices')?.getAttribute('data-choice-mode'),
    q2.querySelectorAll('.print-choice-mark--multiple').length,
    q2.querySelector('.print-choice-mark--single'), q2.querySelector('.answer-lines'),
    q2.textContent?.match(/加速度恒定/g)?.length,
    Boolean(section('q3_essay').querySelector('.answer-lines--essay')),
    q4.querySelector('.print-choices'), Boolean(q4.querySelector('.answer-lines')),
    q4.querySelector('.formatted-reply')?.textContent?.includes('A. 甲'),
    Boolean(section('q5_numeric').querySelector('.answer-lines')),
  ]).toEqual([
    'q1_single', true, 'single', 2, null, null, ['A', 'B'], '下列哪项正确？', true,
    true, 'multiple', 2, null, null, 1, true, null, true, true, true,
  ]);
});

it('stripChoiceOptionsSuffix 仅移除与结构化选项完全吻合的尾部副本', () => {
  const choice = { multiple: false, options: [{ label: 'A', text: '一' }, { label: 'B', text: '二' }] };
  const one = { multiple: false, options: [{ label: 'A', text: '一' }] };
  expect([
    stripChoiceOptionsSuffix('题干\nA. 一\nB. 二', choice),
    stripChoiceOptionsSuffix('题干\nA. 一\nB. 二\n说明', choice),
    stripChoiceOptionsSuffix('题干\nA. 不同\nB. 二', choice),
    stripChoiceOptionsSuffix('题干\nA. 一\nB. 二', null),
    stripChoiceOptionsSuffix('题干\nA. 一', one),
  ]).toEqual(['题干', '题干\nA. 一\nB. 二\n说明', '题干\nA. 不同\nB. 二', '题干\nA. 一\nB. 二', '题干\nA. 一']);
});

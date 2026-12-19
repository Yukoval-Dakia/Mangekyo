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
  return {
    revision: 3,
    title: '运动学小测',
    questions: [
      {
        id: 'q1_single', kind: 'exact', prompt: '下列哪项正确？\nA. $x=t$\nB. $x=t^2$',
        choice: { multiple: false, options: [{ label: 'A', text: '$x=t$' }, { label: 'B', text: '$x=t^2$' }] },
        sharedMaterials: shared, answers: ['SECRET_SINGLE_ANS'], explanation: 'SECRET_EXPLANATION',
      },
      {
        id: 'q2_multi', kind: 'rubric',
        prompt: '哪些陈述成立？\nA. 加速度恒定\nB. 速度随时间线性变化，且初速度为零',
        choice: {
          multiple: true,
          options: [{ label: 'A', text: '加速度恒定' }, { label: 'B', text: '速度随时间线性变化，且初速度为零' }],
        },
        sharedMaterials: shared, rubric: 'SECRET_RUBRIC',
      },
      { id: 'q3_essay', kind: 'rubric', prompt: '请写出位移公式的推导过程。', rubric: 'SECRET_ESSAY_RUBRIC' },
      { id: 'q4_legacy', kind: 'exact', prompt: '旧题不含结构化选项：\nA. 甲\nB. 乙' },
      { id: 'q5_numeric', kind: 'numeric', prompt: '当 $t=3$ 时求速度。', unit: 'm/s', answer: 99999 },
    ],
  };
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

  const main = view.container.querySelector('main.print-paper')!;
  const text = main.textContent ?? '';
  expect(main.getAttribute('data-paper-id')).toBe(PAPER_ID);
  expect(calls).toContain(`/papers/${PAPER_ID}/presentation`);
  expect(text).toContain('运动学小测');
  expect(text).not.toContain(PAPER_ID);
  expect(text).not.toContain('卷号');
  for (const q of sheet.questions) expect(text).not.toContain(q.id);
  expect(text).not.toMatch(/SECRET_|99999/);
  expect(text).toContain('完成第 1–2 题');
  expect(text).toContain('实验背景');
  expect(text).toContain('单位　m/s');

  const q1 = view.container.querySelector('section[data-question-id="q1_single"]')!;
  const q1Choices = [...q1.querySelectorAll('.print-choice')];
  expect(q1.id).toBe('q1_single');
  expect(q1.querySelector('h2')?.textContent).toContain('单选题');
  expect(q1.querySelector('.print-choices')?.getAttribute('data-choice-mode')).toBe('single');
  expect(q1.querySelectorAll('.print-choice-mark--single')).toHaveLength(2);
  expect(q1.querySelector('.print-choice-mark--multiple')).toBeNull();
  expect(q1Choices.map(el => el.getAttribute('data-choice-label'))).toEqual(['A', 'B']);
  expect(q1.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(2);
  expect(q1.querySelector('.answer-lines')).toBeNull();
  expect(q1.querySelector('.formatted-reply')?.textContent).toBe('下列哪项正确？');

  const q2 = view.container.querySelector('section[data-question-id="q2_multi"]')!;
  expect(q2.querySelector('h2')?.textContent).toContain('多选题');
  expect(q2.querySelector('.print-choices')?.getAttribute('data-choice-mode')).toBe('multiple');
  expect(q2.querySelectorAll('.print-choice-mark--multiple')).toHaveLength(2);
  expect(q2.querySelector('.print-choice-mark--single')).toBeNull();
  expect(q2.querySelector('.answer-lines')).toBeNull();
  expect(q2.textContent?.match(/加速度恒定/g)).toHaveLength(1);

  const q3 = view.container.querySelector('section[data-question-id="q3_essay"]')!;
  expect(q3.querySelector('.answer-lines--essay')).toBeTruthy();
  const q4 = view.container.querySelector('section[data-question-id="q4_legacy"]')!;
  expect(q4.querySelector('.print-choices')).toBeNull();
  expect(q4.querySelector('.answer-lines')).toBeTruthy();
  expect(q4.querySelector('.formatted-reply')?.textContent).toContain('A. 甲');
  const q5 = view.container.querySelector('section[data-question-id="q5_numeric"]')!;
  expect(q5.querySelector('.answer-lines')).toBeTruthy();
});

it('stripChoiceOptionsSuffix 仅移除与结构化选项完全吻合的尾部副本', () => {
  const choice = { multiple: false, options: [{ label: 'A', text: '一' }, { label: 'B', text: '二' }] };
  expect(stripChoiceOptionsSuffix('题干\nA. 一\nB. 二', choice)).toBe('题干');
  expect(stripChoiceOptionsSuffix('题干\nA. 一\nB. 二\n说明', choice)).toBe('题干\nA. 一\nB. 二\n说明');
  expect(stripChoiceOptionsSuffix('题干\nA. 不同\nB. 二', choice)).toBe('题干\nA. 不同\nB. 二');
  expect(stripChoiceOptionsSuffix('题干\nA. 一\nB. 二', null)).toBe('题干\nA. 一\nB. 二');
  const one = { multiple: false, options: [{ label: 'A', text: '一' }] };
  expect(stripChoiceOptionsSuffix('题干\nA. 一', one)).toBe('题干\nA. 一');
});

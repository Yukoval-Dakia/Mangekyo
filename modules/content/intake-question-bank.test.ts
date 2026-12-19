import { expect, it } from 'vitest';
import { answerableDraft } from './views/intake-question-bank.ts';

it('有选项也不能替代题图、图注或设问', () => {
  const draft = {
    questionType: 'single_choice', stem: 'x', diagramDescription: 'y', diagramCropRef: { bbox: [0, 0, 700, 500] },
    options: [{ label: 'A', text: '甲' }, { label: 'B', text: '乙' }],
  };
  expect(answerableDraft(draft)).toBe(true);
  for (const incomplete of [
    { diagramRequired: true }, { diagramDescription: '' }, { diagramDescription: 'x' }, { diagramCropRef: null },
    { diagramCropRef: { bbox: [0, 0, 1000, 1000] } },
  ]) expect(answerableDraft({ ...draft, ...incomplete })).toBe(false);
});

it('选择题必须有可区分的标签和选项正文', () => {
  for (const questionType of ['single_choice', 'multiple_choice']) {
    const valid = (label: string, text = '乙') => answerableDraft({
      questionType, stem: '选出正确项', options: [{ label: 'A', text: '甲' }, { label, text }],
    });
    expect(valid('Ｂ')).toBe(true);
    for (const label of ['', ' ', 'A', ' ａ ', 'B,C', 'B、C', 'B C']) expect(valid(label)).toBe(false);
    for (const text of ['', '  ', ' 甲 ', 'Ａ']) expect(valid('B', text)).toBe(false);
  }
});

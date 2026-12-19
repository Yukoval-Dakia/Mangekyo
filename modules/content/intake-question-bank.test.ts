import { expect, it } from 'vitest';
import { answerableDraft } from './views/intake-question-bank.ts';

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

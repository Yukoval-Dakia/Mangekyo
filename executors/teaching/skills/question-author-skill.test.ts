import { expect, it } from 'vitest';
import { QuestionAuthorSkill } from './question-author-skill.ts';

it('keeps mathematical distinctions and code formatting in authored questions', () => {
  const prompt = '判断 x > -2\n```python\nif x > -2:\n    print(x)\n```';
  const questions = [{ title: '判断', prompt, answer: 'x > -2', explanation: '第一行\n    第二行', hints: ['方向', '第一步', '思路'] }];
  expect(QuestionAuthorSkill.parse({ questions }, '', {
    context: { topic: '不等式', existingQuestionPrompts: [prompt.replaceAll('-2', '+2'), prompt.replaceAll('>', '<')] },
    mode: 'concept_gap', count: 1, format: 'text',
  })).toMatchObject([{ prompt, answer: 'x > -2', explanation: '第一行\n    第二行' }]);
});

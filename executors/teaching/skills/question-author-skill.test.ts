import { expect, it } from 'vitest';
import { authorQuestionsWithModel, QuestionAuthorSkill } from './question-author-skill.ts';
import { TeachingError, type CompletionTransport } from '@mangekyo/executor-llm-transport';
import { deps } from '../test/chat.ts';

it('keeps mathematical distinctions and code formatting in authored questions', () => {
  const prompt = '判断 x > -2\n```python\nif x > -2:\n    print(x)\n```';
  const questions = [{ title: '判断', prompt, answer: 'x > -2', explanation: '第一行\n    第二行', hints: ['方向', '第一步', '思路'] }];
  expect(QuestionAuthorSkill.parse({ questions }, '', {
    context: { topic: '不等式', existingQuestionPrompts: [prompt.replaceAll('-2', '+2'), prompt.replaceAll('>', '<')] },
    mode: 'concept_gap', count: 1, format: 'text',
  })).toMatchObject([{ prompt, answer: 'x > -2', explanation: '第一行\n    第二行' }]);
});

it.each([true, false])('keeps an unresolved batch and rejects a batch with only conflicts (%s)', async preserve => {
  const question = {
    title: '条件变化', prompt: '判断条件变化对测量值的影响。', answer: '读数偏低',
    explanation: '核对被测量的变化方向。', hints: ['回想量程', '比较数值', '给出结论'],
  };
  const transport: CompletionTransport = async (_url, _raw, _key, id) => {
    if (id.includes('-solve-2')) throw new TeachingError('provider_timeout', '第二路超时');
    if (id.includes('-solve-1')) return { content: JSON.stringify({ answer: preserve ? '读数偏低' : '读数偏高' }) };
    return { content: JSON.stringify({ questions: [question] }) };
  };
  const result = authorQuestionsWithModel({ topic: '物理测量' }, {
    provider: deps.provider, mode: 'concept_gap', requestId: 'author-batch', transport,
  });
  if (preserve) {
    await expect(result).resolves.toMatchObject({
      questions: [{ verification: { status: 'unverified', summary: expect.stringContaining('1/2 路') } }],
    });
  } else {
    await expect(result).rejects.toMatchObject({ status: 502, message: expect.stringContaining('实质答案冲突') });
  }
});

import { expect, it } from 'vitest';
import { authorQuestionsWithModel, QuestionAuthorSkill } from './question-author-skill.ts';
import { TeachingError, type CompletionTransport } from '@mangekyo/executor-llm-transport';
import { deps } from '../test/chat.ts';

const rigor = { experiment: null, decimal: null, premises: [] };

it('keeps mathematical distinctions and code formatting in authored questions', () => {
  const prompt = '判断 x > -2\n```python\nif x > -2:\n    print(x)\n```';
  const questions = [{ rigor, title: '判断', prompt, answer: 'x > -2', explanation: '第一行\n    第二行', hints: ['方向', '第一步', '思路'] }];
  expect(QuestionAuthorSkill.parse({ questions }, '', {
    context: { topic: '不等式', existingQuestionPrompts: [prompt.replaceAll('-2', '+2'), prompt.replaceAll('>', '<')] },
    mode: 'concept_gap', count: 1, format: 'text',
  })).toMatchObject([{ prompt, answer: 'x > -2', explanation: '第一行\n    第二行' }]);
});

it.each([true, false])('keeps an unresolved batch and rejects a batch with only conflicts (%s)', async preserve => {
  const question = {
    rigor, title: '条件变化', prompt: '判断条件变化对测量值的影响。', answer: '读数偏低',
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

const base = {
  title: '实验设计', prompt: '设计实验验证甲状腺激素能抑制垂体分泌 TSH。',
  answer: '提高甲状腺激素浓度后 TSH 分泌量减少。', explanation: '控制其他条件相同。',
  hints: ['对照', '测量', '比较'],
};
const experiment = { kind: 'verification', variables: 1, conclusions: 1, countercase: false };
const parse = (question: object, calculatorAllowed = false) => QuestionAuthorSkill.parse({ questions: [question] }, '', {
  context: { topic: '浙江选考', discipline_context: { calculatorAllowed } }, mode: 'concept_gap', count: 1, format: 'text',
});

it.each([{ variables: 2 }, { conclusions: 2 }, { countercase: true }])('rejects inconsistent verification %j', change => {
  expect(() => parse({ ...base, rigor: { ...rigor, experiment: { ...experiment, ...change } } })).toThrow('检查');
});

it('requires the audit and accepts single predictions and exploratory branches without persisting the audit', () => {
  expect(() => parse(base)).toThrow('检查');
  expect(parse({ ...base, rigor: { ...rigor, experiment } })[0]).not.toHaveProperty('rigor');
  expect(parse({
    ...base, prompt: '探究光照对生长的影响。', answer: '若有差异则分析方向，若无差异则说明未见显著影响。',
    rubric: ['分类讨论'], rigor: { ...rigor, experiment: 'exploration' },
  })).toHaveLength(1);
});

it.each([
  ['pH', 'lg 1.8 ≈ 0.2553'], ['lg 2', 'lg 2 ≈ 0.3010'], ['ln 2', 'ln 2 ≈ 0.6931'],
  ['√2', '√2 ≈ 1.4142'], ['2^(1/3)', '2^(1/3) ≈ 1.2599'],
])('requires actual givens for decimal %s under the exam policy', (expression, given) => {
  const prompt = '求 ' + expression + '，保留两位小数。';
  const decimal = { calculatorAllowed: true, constants: [] };
  const question = { ...base, prompt, rigor: { ...rigor, decimal } };
  expect(() => parse(question)).toThrow('检查');
  expect(parse(question, true)).toHaveLength(1);
  const quoted = { ...question, rigor: { ...rigor, decimal: { calculatorAllowed: false, constants: [given] } } };
  expect(() => parse(quoted)).toThrow('检查');
  expect(parse({ ...quoted, prompt: prompt + given })).toHaveLength(1);
  expect(parse({ ...base, prompt: '写出 ' + expression + ' 的解析表达式。', rigor })).toHaveLength(1);
});

it('allows a premise in the shared stem, never in another part or only in the answer', () => {
  const mechanism = '药物阻断递质与受体结合';
  const part = { label: '甲', prompt: '说明传递变化。', answer: mechanism, rigor: { ...rigor, premises: [mechanism] } };
  const q = { ...base, prompt: '药物仅与突触后膜受体结合。', rigor, parts: [part] };
  expect(() => parse(q)).toThrow('检查');
  expect(() => parse({ ...q, parts: [part, { ...part, label: '乙', prompt: mechanism }] })).toThrow('检查');
  expect(parse({ ...q, prompt: mechanism })).toHaveLength(1);
});

import { expect, it } from 'vitest';
import type { QuestionAsset } from './asset-contract.ts';
import { assetSummary, publicQuestionBlocks, questionContractHints } from './asset-display.ts';

const question: QuestionAsset = {
  kind: 'question',
  title: '一次方程',
  promptBlockId: 'prompt',
  blocks: [{ id: 'prompt', parentId: null, body: { kind: 'text', text: '求 x。' } }],
};

it('prefers answer and rubric blocks while retaining equivalent answers and KC IDs', () => {
  const hints = questionContractHints({
    ...question,
    blocks: [
      ...question.blocks,
      { id: 'answer', parentId: null, body: { kind: 'text', text: '参考答案：x = 2\n评分要点：写出移项过程' } },
    ],
    assessment_contract: [
      {
        parameters: { referenceAnswer: '契约答案', rubric: '契约评分', equivalentAnswers: [{ value: ' 2 ' }, { value: 2 }] },
        kcLinks: [{ kcId: 'linear-equation' }],
      },
      {
        parameters: { equivalentAnswers: [{ value: '   ' }, { value: '2.0' }, { value: null }] },
        kcLinks: [{ kcId: 'equivalence' }, { kcId: 'linear-equation' }],
      },
    ],
  });

  expect(hints).toEqual({
    answer: 'x = 2',
    rubric: '写出移项过程',
    equivalentAnswers: ['2', '2', '2.0'],
    kcIds: ['linear-equation', 'equivalence', 'linear-equation'],
  });
});

it.each([
  { parameters: { referenceAnswer: ' 参考值 ', value: 3 }, answer: '参考值' },
  { parameters: { value: 3 }, answer: '3' },
  { parameters: { referenceAnswer: ' ' }, answer: '第四种写法' },
])('falls back to $answer using the assessment contract', ({ parameters, answer }) => {
  const hints = questionContractHints({
    ...question,
    assessment_contract: [
      { parameters: { ...parameters, rubric: '  ', equivalentAnswers: [{ value: ' 第四种写法 ' }] } },
      { parameters: { rubric: '  写出等式变形  ' } },
      { parameters: { rubric: '后续评分说明' } },
    ],
  });

  expect(hints).toEqual({ answer, rubric: '写出等式变形', equivalentAnswers: ['第四种写法'], kcIds: [] });
});

it('returns empty hints when the assessment contract and solution blocks are absent', () => {
  const empty = { answer: undefined, rubric: undefined, equivalentAnswers: [], kcIds: [] };
  expect(questionContractHints(question)).toEqual(empty);
  expect(questionContractHints({ ...question, assessment_contract: [] })).toEqual(empty);
});

it('MAN-310 strips editorial syntax from search and checks reconstructed solution markers', () => {
  const block = (text: string) => ({ id: 'b', parentId: 'prompt', body: { kind: 'text' as const, text } });
  const clean = block(':mark[速度]{kind=key}和:ink[位移]{tone=accent}。:note[规定正方向]');
  expect(assetSummary({ blocks: [clean] })).toBe('速度和位移。（规定正方向）');
  const hidden = block('答:ink[案]{tone=warn}：42');
  expect(publicQuestionBlocks({ ...question, blocks: [...question.blocks, hidden] })).toEqual(question.blocks);
});

import { factId, learnerId } from '@mangekyo/kernel';
import { expect, it } from 'vitest';
import { buildAuthoredQuestionCommands } from './question-authoring.ts';
import { parseQuestionWrite } from './question-writes.ts';
import { parseEdgeWrite } from './knowledge-edge.ts';

it('writes a stem, two independently graded parts and pinned part edges', async () => {
  const learner = learnerId('01KFS4AAA00000000000000001');
  const draft = { prompt: '已知 x=2', answer: '2 和 4', explanation: '分别代入。', hints: ['读已知条件', '代入 x=2', '按题号逐一计算'], parts: [
    { label: '(1)', prompt: '求 x', answer: '2' },
    { label: '(2)', prompt: '求 x²', answer: '4', rubric: ['平方'], explanation: '2×2' },
  ] };
  const base = { requestId: 'multi-1', mode: 'concept_gap', learner, witnesses: [] } as const;
  const { commands, questions } = await buildAuthoredQuestionCommands({ ...base, drafts: [draft] });
  const writes = commands.filter(command => command.type === 'content.saveQuestion').map(command => parseQuestionWrite(command.input));
  const parent = writes[0]!.id;
  expect(writes.slice(1).map(write => write.id)).toEqual(questions.map(question => question.id));
  expect(writes[1]).toMatchObject({ asset: { blocks: expect.arrayContaining([{ id: 'explanation', parentId: null,
    body: { kind: 'text', text: '分别代入。' } }]) } });
  expect(writes[2]).toMatchObject({ asset: { basis: [{ id: parent, rev: 1 }], blocks: [
    { body: { kind: 'sharedMaterial', source: { fact: { learner, id: parent, rev: 1 }, anchor: { kind: 'block', blockId: 'prompt' } } } },
    { body: { text: '(2) 求 x²' } }, { body: { text: '参考答案：4\n评分要点：平方' } }, { body: { text: '2×2' } },
    { id: 'hints' },
  ] } });
  const edges = commands.filter(command => command.type === 'content.createKnowledgeEdge').map(command => parseEdgeWrite(command.input).edge);
  expect(edges).toMatchObject(questions.map(({ id }, index) => ({ kind: 'part_of', scope: `question-part:${index + 1}`,
    from: { sourceUse: { id } }, to: { sourceUse: { id: parent } } })));
  await expect(buildAuthoredQuestionCommands({ ...base, drafts: [{ ...draft, parts: [] }] })).rejects.toThrow();
});

it.each([{ parentConceptIds: undefined }, { parentConceptIds: [] }])(
  'inherits caller concepts when a suite has parent concepts $parentConceptIds', async ({ parentConceptIds }) => {
    const learner = learnerId('01KFS4AAA00000000000000001');
    const concept = factId('01KFS4AAA00000000000000002');
    const { commands, questions } = await buildAuthoredQuestionCommands({
      requestId: 'suite-concepts', mode: 'concept_gap', learner, conceptIds: [concept],
      witnesses: [{ id: concept, rev: 1, epoch: '0', type: 'content.asset', kind: 'concept', title: '代入' }],
      drafts: [{ prompt: '已知 x=2', answer: '2 和 4', ...(parentConceptIds ? { conceptIds: parentConceptIds } : {}),
        parts: [{ label: '(1)', prompt: '求 x', answer: '2' },
          { label: '(2)', prompt: '求 x²', answer: '4', conceptIds: [] }] }],
    });
    const targets = commands.filter(command => command.type === 'content.createKnowledgeEdge')
      .map(command => parseEdgeWrite(command.input).edge).filter(edge => edge.kind === 'targets_concept');
    expect(targets).toMatchObject([{ from: { sourceUse: { id: questions[0]!.id } }, to: { sourceUse: { id: concept } } }]);
  });

it('preserves the suite variant on inherited edges and honors a part override', async () => {
  const learner = learnerId('01KFS4AAA00000000000000001');
  const sourceQuestionId = factId('01KFS4AAA00000000000000002');
  const variant = { familyId: 'square-suite', relation: 'numbers_only', preserved: ['平方模型'],
    changed: ['代入数字'], spoilsNext: 'none' } as const;
  const override = { ...variant, spoilsNext: 'former' } as const;
  const draft = { prompt: '已知 x=3', answer: '3、9、27', variant, parts: [
    { label: '(1)', prompt: '求 x', answer: '3' },
    { label: '(2)', prompt: '求 x²', answer: '9' },
    { label: '(3)', prompt: '求 x³', answer: '27', variant: override },
  ] };
  const { commands, questions } = await buildAuthoredQuestionCommands({
    requestId: 'suite-variant', mode: 'mistake_variant', learner, sourceQuestionId, drafts: [draft],
    witnesses: [{ id: sourceQuestionId, rev: 1, epoch: '0', type: 'content.asset', kind: 'question' }],
  });
  const edges = commands.filter(command => command.type === 'content.createKnowledgeEdge')
    .map(command => parseEdgeWrite(command.input).edge).filter(edge => edge.kind === 'variant_of');
  expect(edges).toMatchObject([variant, variant, override].map((metadata, index) => ({
    from: { sourceUse: { id: questions[index]!.id } }, to: { sourceUse: { id: sourceQuestionId } }, variant: metadata,
  })));
});

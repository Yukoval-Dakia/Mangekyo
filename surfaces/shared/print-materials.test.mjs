import { expect, it } from 'vitest';
import { groupPrintQuestions } from '../web/src/print-materials.ts';

it('groups adjacent rubric, exact, numeric and bank questions by their shared text', () => {
  const passage = { pieces: [{ blockId: 'p1', text: '长篇阅读材料' }], source: { id: 'parent', rev: 1 } };
  const grouped = ['rubric', 'exact', 'numeric', 'bank'].map(kind => ({
    kind, sharedMaterials: [kind === 'bank' ? { pieces: passage.pieces } : passage],
  }));
  const distinct = { kind: 'exact', sharedMaterials: [{ ...passage, pieces: [{ blockId: 'p2', text: '另一篇' }] }] };
  expect(groupPrintQuestions([...grouped, distinct, grouped[0]]).map(group => [group.start, group.questions.length]))
    .toEqual([[0, 4], [4, 1], [5, 1]]);
});

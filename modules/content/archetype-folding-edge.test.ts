import { expect, it } from 'vitest';
import { factId, type FactId } from '@mangekyo/kernel';
import { foldArchetypeClusters } from './views/archetype-folding.ts';

const id = (tail: string): FactId => factId(`01KMAN11C000000000000000${tail}`);

it('keeps equidistant variants standalone and ignores withdrawn anchors before tracing families', () => {
  const [a, b, left, mid, right, extra, withdrawn] = [id('20'), id('21'), id('22'), id('23'), id('24'), id('25'), id('26')];
  const questions = [left, mid, right, extra].map(key => ({ id: key, title: key }));
  const edges = [
    { kind: 'instance_of', fromId: left, toId: a },
    { kind: 'instance_of', fromId: right, toId: b },
    { kind: 'variant_of', fromId: left, toId: mid, changed: ['左'] },
    { kind: 'variant_of', fromId: mid, toId: right, changed: ['右'] },
    { kind: 'variant_of', fromId: right, toId: extra, changed: ['条件'] },
    { id: withdrawn, kind: 'instance_of', fromId: mid, toId: a },
    { id: withdrawn, kind: 'instance_of', fromId: mid, toId: a, retracted: true },
  ] as const;
  const projected = foldArchetypeClusters({ questions, edges });
  expect(projected.standaloneQuestionIds).toEqual([mid]);
  expect(projected.cards.map(card => [card.archetypeId, card.coveredQuestionIds, card.variationDimensions]))
    .toEqual([[b, [right, extra], ['条件']], [a, [left], []]]);
  expect(foldArchetypeClusters({ questions, edges: [...edges].reverse() })).toEqual(projected);
});

it('propagates a tied family through unanchored variants until a conflicting anchor is revoked', () => {
  const [a, b, left, right, x, y, tail] = [id('30'), id('31'), id('32'), id('33'), id('34'), id('35'), id('36')];
  const questions = [left, right, x, y, tail].map(key => ({ id: key, title: key }));
  const edges = [
    { kind: 'instance_of', fromId: left, toId: a },
    { kind: 'instance_of', fromId: right, toId: b },
    { kind: 'variant_of', fromId: left, toId: right, familyId: 'F' },
    { kind: 'variant_of', fromId: x, toId: y, familyId: ' F ' },
    { kind: 'variant_of', fromId: y, toId: tail },
  ] as const;
  expect(foldArchetypeClusters({ questions, edges }).standaloneQuestionIds).toEqual([x, y, tail]);
  const resolved = foldArchetypeClusters({ questions, edges, revokedIds: new Set([b]) });
  expect(resolved.cards).toMatchObject([{ archetypeId: a, coveredQuestionIds: [left, right, x, y, tail] }]);
  expect(resolved.cards[0]?.coveredQuestions[0]?.via).toBe('instance_of');
});

it('用途不足或已撤回的题目不会通过母题或后续修订重新出现', () => {
  const [hidden, withdrawn, visible, arch] = [id('01'), id('02'), id('03'), id('09')];
  const folded = foldArchetypeClusters({
    requiredPurpose: 'teaching',
    archetypes: [{ id: arch, title: '母题', purpose: ['teaching'] }],
    questions: [
      { id: hidden, title: '私藏', purpose: ['storage'] },
      { id: withdrawn, title: '撤题', retracted: true },
      { id: withdrawn, title: '撤题修订', purpose: ['all'] },
      { id: visible, title: '正常', purpose: ['all'] },
    ],
    edges: [hidden, withdrawn, visible].map(fromId => ({ kind: 'instance_of', fromId, toId: arch })),
  });
  expect(folded.cards.map(card => card.coveredQuestionIds)).toEqual([[visible]]);
  expect(folded.standaloneQuestionIds).toEqual([]);
});

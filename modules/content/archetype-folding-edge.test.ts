import { expect, it } from 'vitest';
import { factId, type FactId } from '@mangekyo/kernel';
import { foldArchetypeClusters } from './views/archetype-folding.ts';

const id = (tail: string): FactId => factId(`01KMAN11C000000000000000${tail}`);

it('keeps equidistant variants standalone, propagates tied families until revocation, and filters hidden items', () => {
  const [a, b, left, mid, right, extra, withdrawn] =
    [id('20'), id('21'), id('22'), id('23'), id('24'), id('25'), id('26')] as const;
  const q1 = [left, mid, right, extra].map(key => ({ id: key, title: key }));
  const e1 = [
    { kind: 'instance_of', fromId: left, toId: a }, { kind: 'instance_of', fromId: right, toId: b },
    { kind: 'variant_of', fromId: left, toId: mid, changed: ['左'] },
    { kind: 'variant_of', fromId: mid, toId: right, changed: ['右'] },
    { kind: 'variant_of', fromId: right, toId: extra, changed: ['条件'] },
    { id: withdrawn, kind: 'instance_of', fromId: mid, toId: a },
    { id: withdrawn, kind: 'instance_of', fromId: mid, toId: a, retracted: true },
  ] as const;
  const projected = foldArchetypeClusters({ questions: q1, edges: e1 });
  const [a2, b2, l2, r2, x, y, tail] =
    [id('30'), id('31'), id('32'), id('33'), id('34'), id('35'), id('36')] as const;
  const q2 = [l2, r2, x, y, tail].map(key => ({ id: key, title: key }));
  const e2 = [
    { kind: 'instance_of', fromId: l2, toId: a2 }, { kind: 'instance_of', fromId: r2, toId: b2 },
    { kind: 'variant_of', fromId: l2, toId: r2, familyId: 'F' },
    { kind: 'variant_of', fromId: x, toId: y, familyId: ' F ' }, { kind: 'variant_of', fromId: y, toId: tail },
  ] as const;
  const resolved = foldArchetypeClusters({ questions: q2, edges: e2, revokedIds: new Set([b2]) });
  const [hidden, w3, visible, arch] = [id('01'), id('02'), id('03'), id('09')] as const;
  const folded = foldArchetypeClusters({
    requiredPurpose: 'teaching', archetypes: [{ id: arch, title: '母题', purpose: ['teaching'] }],
    questions: [
      { id: hidden, title: '私藏', purpose: ['storage'] }, { id: w3, title: '撤题', retracted: true },
      { id: w3, title: '撤题修订', purpose: ['all'] }, { id: visible, title: '正常', purpose: ['all'] },
    ],
    edges: [hidden, w3, visible].map(fromId => ({ kind: 'instance_of', fromId, toId: arch })),
  });
  expect([
    projected.standaloneQuestionIds,
    projected.cards.map(c => [c.archetypeId, c.coveredQuestionIds, c.variationDimensions]),
    foldArchetypeClusters({ questions: q1, edges: [...e1].reverse() }),
    foldArchetypeClusters({ questions: q2, edges: e2 }).standaloneQuestionIds,
    resolved.cards, resolved.cards[0]?.coveredQuestions[0]?.via,
    folded.cards.map(c => c.coveredQuestionIds), folded.standaloneQuestionIds,
  ]).toMatchObject([
    [mid], [[b, [right, extra], ['条件']], [a, [left], []]], projected, [x, y, tail],
    [{ archetypeId: a2, coveredQuestionIds: [l2, r2, x, y, tail] }], 'instance_of', [[visible]], [],
  ]);
});

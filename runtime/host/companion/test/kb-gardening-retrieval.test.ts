import { describe, expect, it } from 'vitest';
import { factId, type FactId } from '@mangekyo/kernel';
import { classifyEvidenceNovelty } from '@mangekyo/module-activity/views/evidence';
import { buildKbGardeningPlan } from '../../../../modules/companion/views/kb-gardening.ts';
import { mistakeCrystalType } from '../../../../modules/companion/views/mistake-crystal-def.ts';
import { retrieveStudioContext } from '../../knowledge/studio-retrieval.ts';

describe('kb gardening host retrieval', () => {
  const id = (tail: string): FactId => factId(`01KFS4W4C000000000000000${tail}`);

  it('clusters fuzzy crystals, opens crystal in studio retrieval, and emits multi-question evidence slices', async () => {
    const c1 = id('A1'), a1 = id('A2'), a2 = id('A3'), a3 = id('A4'), a4 = id('A5'), cryId = id('A6'), p1 = id('B1'), p2 = id('B2'), qSrc1 = id('B3'), qSrc2 = id('B4');
    const plan = buildKbGardeningPlan({ nowIso: '2026-11-26T00:00:00Z', requiredPurpose: 'teaching', entities: [{ id: c1, kind: 'concept', canonicalName: '链式法则', purpose: ['teaching'] }], attemptOutcomes: [a1, a2, a3, a4].map(aid => ({ id: aid, rev: 1, epoch: '1', incorrectItems: ['q1'], purpose: ['teaching'] })), mistakeSignals: [{ id: id('C1'), rev: 1, epoch: '1', text: '复合函数求导忘记乘内层函数导数', conceptIds: [c1], errorStage: 'execution', purpose: ['teaching'], evidence: [{ id: a1, rev: 1, epoch: '1', itemId: 'q1', direction: 'support' }] }, { id: id('C2'), rev: 1, epoch: '1', text: '复合函数求导时忘记乘内层导数项', conceptIds: [c1], errorStage: 'execution', purpose: ['teaching'], evidence: [{ id: a2, rev: 1, epoch: '1', itemId: 'q1', direction: 'support' }] }, { id: id('C3'), rev: 1, epoch: '1', text: '求导计算里经常漏乘内层函数的导数', conceptIds: [c1], errorStage: 'execution', purpose: ['teaching'], evidence: [{ id: a3, rev: 1, epoch: '1', itemId: 'q1', direction: 'support' }] }, { id: id('C4'), rev: 1, epoch: '1', text: '反证推翻断言', conceptIds: [c1], purpose: ['teaching'], evidence: [{ id: a4, rev: 1, epoch: '1', itemId: 'q1', direction: 'support' }, { id: a1, rev: 1, epoch: '1', itemId: 'q1', direction: 'contradict' }] }, { id: id('C5'), rev: 1, epoch: '1', text: '一'.repeat(110), conceptIds: [c1], purpose: ['teaching'], evidence: [a1, a2, a3].map(aid => ({ id: aid, rev: 1, epoch: '1', itemId: 'q1', direction: 'support' })) }] });
    expect(plan.green.filter(g => g.actionKind === 'publish_mistake_crystal').map(g => [...(g.preview.rule ?? '')].length <= 90 && (g.preview.rule?.endsWith('…') || g.preview.sourceRefs?.length === 3))).toEqual([true, true]);
    const facts = new Map<string, any>([[cryId, { ref: { id: cryId, rev: 1 }, type: mistakeCrystalType, accessEpoch: '1', value: { conceptId: c1, patternKey: 'k1', rule: '链式法则常见错因（3次）：漏乘内层导数', supersedes: null, sourceRefs: [a1, a2, a3].map(aid => ({ id: aid, rev: 1, accessEpoch: '1', itemId: 'q1' })) } }], ...[a1, a2, a3].map(aid => [aid, { ref: { id: aid, rev: 1 }, type: 'activity.workbookAttempt', accessEpoch: '1', value: { feedback: [{ questionId: 'q1', result: 'incorrect' }] } }] as const)]);
    let opened: any;
    await retrieveStudioContext({} as any, { scene: 'companion_turn', query: '链式法则', anchors: [c1] }, { reader: { fact: async (fid: any) => facts.get(fid) }, checkRecipient: async () => {}, openEdge: async () => undefined, openCitations: async () => [], openObject: async () => undefined, openSource: async () => true }, async (_tx, _in, p) => { opened = await p.openCandidate({ id: cryId, rev: 1, epoch: '1', type: mistakeCrystalType, concepts: [c1], basis: [], examId: null }); return { items: [], graph: { nodeCount: 0, edgeCount: 0, capped: false } }; }, undefined, new Date('2026-11-26T00:00:00Z'), new Set());
    expect(opened).toMatchObject({ pedagogy: 0.98, cluster: c1, point: { topic: 'misconception', state: 'observed' } });
    const seenObs = classifyEvidenceNovelty([
      { submission: { id: a2, rev: 1 as any }, itemId: 'q1', paperId: String(p2), sourceQuestionId: String(qSrc1), occurredAt: '2026-11-21T00:00:00.000Z', concepts: [c1], helpLevel: 'independent', result: 'correct' },
      { submission: { id: a2, rev: 1 as any }, itemId: 'q3', paperId: String(p2), sourceQuestionId: String(id('B5')), occurredAt: '2026-11-21T00:00:00.000Z', concepts: [c1], helpLevel: 'independent', result: 'correct' },
      { submission: { id: a1, rev: 1 as any }, itemId: 'q1', paperId: String(p1), sourceQuestionId: String(qSrc1), occurredAt: '2026-11-20T00:00:00.000Z', concepts: [c1], helpLevel: 'independent', result: 'correct' },
      { submission: { id: a1, rev: 1 as any }, itemId: 'q2', paperId: String(p1), sourceQuestionId: String(qSrc2), occurredAt: '2026-11-20T00:00:00.000Z', concepts: [c1], helpLevel: 'independent', result: 'correct' },
    ]);
    expect(seenObs.map(o => [o.itemId, o.novelty])).toEqual([['q1', 'isomorphic'], ['q2', 'isomorphic'], ['q1', 'same'], ['q3', 'transfer']]);
  });
});

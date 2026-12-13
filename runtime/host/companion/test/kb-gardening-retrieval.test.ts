import { describe, expect, it } from 'vitest';
import { factId, type FactId } from '@mangekyo/kernel';
import { classifyEvidenceNovelty } from '@mangekyo/module-activity/views/evidence';
import { mistakeCrystalType } from '../../../../modules/companion/views/mistake-crystal-def.ts';
import { openStudioRetrieval } from '../../knowledge/studio-retrieval.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { studioHost, studioLearner } from '../../core/identity.ts';
import { seedStudioFact, mutateFactAccess } from './fixtures/studio-pg.ts';

describe('kb gardening host retrieval', () => {
  const id = (tail: string): FactId => factId(`01KFS4W4C000000000000000${tail}`);

  it('历史结晶经统一读源重开，任一原始作答撤权后立即失效', { timeout: 20000 }, async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const conceptId = id('A1'), attempts = [id('A2'), id('A3'), id('A4')], crystal = id('A6');
      const host = studioHost(db);
      const rule = '使用链式法则时别漏乘内层导数。';
      await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
        for (const attempt of attempts) await seedStudioFact(tx, tick, attempt, 'activity.workbookAttempt', {
          feedback: [{ questionId: 'q1', result: 'incorrect' }],
        });
        await seedStudioFact(tx, tick, crystal, mistakeCrystalType, {
          conceptId, patternKey: 'k1', rule, supersedes: null,
          sourceRefs: attempts.map(id => ({ id, rev: 1, accessEpoch: '0', itemId: 'q1' })),
        });
      }));
      const lookup = () => host.snapshot(async tx => {
        const retrieval = await openStudioRetrieval(tx, [conceptId], 'learner');
        return retrieval.openCandidate({
          id: crystal, rev: 1, epoch: '0', type: mistakeCrystalType, concepts: [conceptId], basis: [], examId: null,
        });
      });
      expect(await lookup()).toMatchObject({
        pedagogy: 0.98, cluster: conceptId, point: { topic: 'misconception', state: 'observed', text: rule },
      });
      await mutateFactAccess(db, attempts[0]!, { purpose: ['storage'], bumpEpoch: true });
      expect(await lookup()).toBeUndefined();
    }, { postgres: false });
  });

  it('emits multi-question evidence slices', () => {
    const c1 = id('A1'), a1 = id('A2'), a2 = id('A3'), p1 = id('B1'), p2 = id('B2'), qSrc1 = id('B3'), qSrc2 = id('B4');
    const seenObs = classifyEvidenceNovelty([
      { submission: { id: a2, rev: 1 as any }, itemId: 'q1', paperId: String(p2), sourceQuestionId: String(qSrc1), occurredAt: '2026-11-21T00:00:00.000Z', concepts: [c1], helpLevel: 'independent', result: 'correct' },
      { submission: { id: a2, rev: 1 as any }, itemId: 'q3', paperId: String(p2), sourceQuestionId: String(id('B5')), occurredAt: '2026-11-21T00:00:00.000Z', concepts: [c1], helpLevel: 'independent', result: 'correct' },
      { submission: { id: a1, rev: 1 as any }, itemId: 'q1', paperId: String(p1), sourceQuestionId: String(qSrc1), occurredAt: '2026-11-20T00:00:00.000Z', concepts: [c1], helpLevel: 'independent', result: 'correct' },
      { submission: { id: a1, rev: 1 as any }, itemId: 'q2', paperId: String(p1), sourceQuestionId: String(qSrc2), occurredAt: '2026-11-20T00:00:00.000Z', concepts: [c1], helpLevel: 'independent', result: 'correct' },
    ]);
    expect(seenObs.map(o => [o.itemId, o.novelty])).toEqual([['q1', 'isomorphic'], ['q2', 'isomorphic'], ['q1', 'same'], ['q3', 'transfer']]);
  });
});

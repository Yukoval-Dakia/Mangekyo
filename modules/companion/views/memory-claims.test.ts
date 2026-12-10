import { factId, learnerId, type FactId } from '@mangekyo/kernel';
import { describe, expect, it } from 'vitest';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { claimType } from './claim.ts';
import { checkMemoryClaimsCurrent, checkMemoryClaimsCurrentBatch } from './memory-claims.ts';

const id = (n: number): FactId => factId(String(n).padStart(26, '0'));

describe('memory claim currency batching', () => {
  it('matches per-claim checks when two assertion rounds merge into one batch', { timeout: 20_000 }, async () => {
    const learner = learnerId(id(99));
    const [kept, replacement, retracted, missing] = [id(1), id(2), id(3), id(4)];
    await withLearnerDatabase(learner, async db => {
      await db.tx({ learner }, async tx => {
        await tx.withLearnerWrite(async tick => {
          const seed = async (fact: FactId, data: Record<string, unknown>, retractedRev: number | null = null) => {
            await tx.insert('facts', {
              learner_id: learner, id: fact, type: claimType, current_rev: 1, retracted_rev: retractedRev,
              created_tick: tick, changed_tick: tick, access_epoch: 0, purpose: ['storage'],
            });
            await tx.insert('fact_revs', {
              learner_id: learner, fact_id: fact, rev: 1, data: JSON.stringify(data), purpose: ['storage'], sticky: false, kind: 'value',
              author: 'companion', command_id: id(100), tick,
            });
          };
          await seed(kept, { version: '1', text: '保留' });
          await seed(replacement, { version: '1', text: '替代', supersedes: { id: kept } });
          await seed(retracted, { version: '1', text: '撤回' }, 1);
        });
      });
      await db.snapshot({ learner }, async tx => {
        const rounds = [[kept, replacement], [retracted, missing]];
        const merged = await checkMemoryClaimsCurrentBatch(tx, rounds.flat());
        const singles = await Promise.all(rounds.flat().map(claim => checkMemoryClaimsCurrent(tx, [claim])));
        expect(rounds.flat().map(claim => merged.has(claim))).toEqual(singles);
        expect(singles).toEqual([false, true, false, false]);
        expect(await checkMemoryClaimsCurrent(tx, [replacement])).toBe(true);
        expect(await checkMemoryClaimsCurrent(tx, [kept, replacement])).toBe(false);
        const mergedRetracted = await checkMemoryClaimsCurrentBatch(tx, rounds.flat(), undefined, undefined, true);
        expect(rounds.flat().map(claim => mergedRetracted.has(claim))).toEqual([false, true, true, false]);
      });
    }, { postgres: Boolean(testDatabaseUrl) });
  });
});

import { listScopedUnderstandingIds } from '../../knowledge/context-regions.ts';
import { expect, it } from 'vitest';
import { invariants } from '../../../../kernel/test/invariants.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { listPinnedTeachingMetadata } from '@mangekyo/module-companion/views/teaching-metadata';
import { listResearchDeltas, listResearchReviewAttempts } from '../../research/research-reads.ts';
import { factId, learnerId, listActiveFactsByTypes, listFactIds, snapshotFactReaders, type Tick } from '../../../../kernel/src/index.ts';
invariants();
it('enforces following requirePurpose cache isolation and revision purpose guards', () => {
  const learner = learnerId('01KFS4AAA00000000000000000'),
    [f1, f2, f3] = [11, 12, 13].map(n => factId(`01KFS4AAA000000000000000${n}`));
  return withLearnerDatabase(
    learner,
    async db => {
      await db.tx({ learner }, tx =>
        tx.withLearnerWrite(async tick => {
          const f = (id: string, type: string, purpose: string[]) => ({
            learner_id: learner,
            id,
            type,
            current_rev: 1,
            purpose,
            created_tick: tick,
            changed_tick: tick,
          });
          const r = (fact_id: string, data: string, purpose: string[]) => ({
            learner_id: learner,
            fact_id,
            rev: 1,
            data,
            purpose,
            sticky: false,
            kind: 'value',
            author: 'learner',
            command_id: fact_id,
            tick,
          });
          await tx.insert('facts', [
            f(f1!, 'note.entry', ['storage']),
            f(f2!, 'activity.workbookAttempt', ['teaching']),
            f(f3!, 'activity.workbookAttempt', ['all']),
          ]);
          const understanding = JSON.stringify({ version: 2, scope: { kind: 'general' } });
          await tx.insert('fact_revs', [r(f1!, '{}', ['storage']), r(f2!, understanding, ['storage']), r(f3!, understanding, ['all'])]);
        }),
      );
      await db.snapshot({ learner }, async tx => {
        const reader = snapshotFactReaders(tx)('storage', () => true),
          ids = <T extends { id: string }>(r: { rows: readonly T[] }) => r.rows.map(x => x.id);
        expect((await reader.fact(f1!, { mode: 'following' })).ref.id).toBe(f1);
        await expect(reader.fact(f1!, { mode: 'following', requirePurpose: 'teaching' })).rejects.toMatchObject({ reason: 'purpose' });
        expect([
          ids(await listPinnedTeachingMetadata(tx, [f2!, f3!], [1, 1])),
          ids(await listActiveFactsByTypes(tx, { types: ['activity.workbookAttempt'], purpose: 'teaching' })),
          await listFactIds(tx, { types: ['activity.workbookAttempt'], purpose: 'teaching' }),
          ids(await listScopedUnderstandingIds(tx, 'activity.workbookAttempt', null)),
          ids(await listResearchDeltas(tx, '0' as Tick, 'x', 'activity.workbookAttempt', 'w', 'g', 't', 'teaching', 10, 'p')),
          ids(await listResearchReviewAttempts(tx, 'activity.workbookAttempt', 'teaching', 10, false, 'p')),
        ]).toEqual(Array(6).fill([f3]));
      });
    },
    { postgres: false },
  );
});

import { describe, expect, it } from 'vitest';
import { readFactCollection } from '../../../../kernel/src/commands/fact-collection.ts';
import { gatherSnapshot } from '../../../../kernel/src/derivations/gather.ts';
import { factId, readRecordedCommand, revalidateManifest } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { cognitiveRebuttalType } from '@mangekyo/module-learner/views/cognitive-rebuttal-values';
import { studioLearner } from '../../core/identity.ts';
import { openMemoryNetwork } from '../../research/memory-network.ts';

describe('MAN-123 cognitive rebuttal kernel write, transitive staleness & cross-restart undoCommand', () => {
  it('writes sticky non-destructive rebuttal, triggers automatic transitive staleness, and rolls back atomically across restart', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const network = openMemoryNetwork(db);

      const clockBefore = (
        await db.query<{ clock: string }>('SELECT clock::text AS clock FROM learners WHERE id = $1', [studioLearner])
      ).rows[0]!.clock;

      // 1. Declare cognitive rebuttal via real kernel command (sticky: true, destructive: false)
      const created = await network.declareCognitiveRebuttal({
        requestId: 'man123-rebuttal-01',
        kind: 'lucky_guess',
        conceptId: '01J00000000000000000000011',
        targetSubmissionId: '01J00000000000000000000022',
        note: '这道选择其实蒙对了',
        declaredAt: '2026-12-08T10:00:00.000Z',
      });
      expect(created.status).toBe('recorded');
      expect(created.undo_token).toBeTruthy();

      const factRow = (
        await db.query<{ type: string; sticky: boolean; current_rev: number; retracted_rev: number | null }>(
          'SELECT type, sticky, current_rev, retracted_rev FROM facts WHERE learner_id = $1 AND id = $2',
          [studioLearner, created.ref.id],
        )
      ).rows[0];
      expect(factRow).toEqual({
        type: cognitiveRebuttalType,
        sticky: true,
        current_rev: 1,
        retracted_rev: null,
      });

      const clockAfterCreate = (
        await db.query<{ clock: string }>('SELECT clock::text AS clock FROM learners WHERE id = $1', [studioLearner])
      ).rows[0]!.clock;
      expect(BigInt(clockAfterCreate)).toBeGreaterThan(BigInt(clockBefore));

      // 2. Gather a real derivation snapshot reading learner.cognitiveRebuttal (exact pattern used by plan/today)
      const { manifest } = await db.snapshot({ learner: studioLearner }, tx =>
        gatherSnapshot(
          { ...db, snapshot: (_, fn) => fn(tx) },
          { learner: studioLearner, purpose: 'storage' },
          async ctx => {
            const ids: string[] = [];
            for await (const fact of readFactCollection(tx, ctx.read, [cognitiveRebuttalType])) {
              ids.push(fact.ref.id);
            }
            return { kind: 'input', data: { ids }, effects: [] };
          },
        ),
      );
      expect(manifest.inputs.some(i => i.kind === 'fact' && i.id === created.ref.id)).toBe(true);
      const validBeforeUndo = await db.snapshot({ learner: studioLearner }, tx => revalidateManifest(tx, manifest, 'storage'));
      expect(validBeforeUndo.kind).toBe('valid');

      // 3. Simulate host restart (fresh openMemoryNetwork(db)) and atomically undo via kernel.undoCommand
      const restarted = openMemoryNetwork(db);
      const undone = await restarted.undoCognitiveRebuttal(created.ref.id, { undo_token: created.undo_token });
      expect(undone.status).toBe('undone');

      // Transitive staleness: manifest automatically becomes stale/invalid with ZERO manual propagation code
      const afterUndoCheck = await db.snapshot({ learner: studioLearner }, tx => revalidateManifest(tx, manifest, 'storage'));
      expect(afterUndoCheck.kind).not.toBe('valid');

      const clockAfterUndo = (
        await db.query<{ clock: string }>('SELECT clock::text AS clock FROM learners WHERE id = $1', [studioLearner])
      ).rows[0]!.clock;
      expect(BigInt(clockAfterUndo)).toBeGreaterThan(BigInt(clockAfterCreate));

      const factAfterUndo = (
        await db.query<{ current_rev: number; retracted_rev: number | null }>(
          'SELECT current_rev, retracted_rev FROM facts WHERE learner_id = $1 AND id = $2',
          [studioLearner, created.ref.id],
        )
      ).rows[0];
      expect(factAfterUndo?.retracted_rev).toBe(factAfterUndo?.current_rev);

      const recorded = await db.snapshot({ learner: studioLearner }, tx => readRecordedCommand(tx, created.commandId));
      expect(recorded?.state).toBe('undone');

      // Replaying the same undo is idempotent (same receipt, no extra write); mismatched fact ID rejects with 404
      const replay = await restarted.undoCognitiveRebuttal(created.ref.id, { undo_token: created.undo_token });
      expect(replay.status).toBe('undone');
      expect(replay.ref?.rev).toBe(undone.ref?.rev);
      await expect(
        restarted.undoCognitiveRebuttal(factId('01J00000000000000000000099'), { undo_token: created.undo_token }),
      ).rejects.toMatchObject({ status: 404 });
    }, { postgres: false });
  });
});

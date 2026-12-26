import { expect, it } from 'vitest';
import { actor, noteEvidence, publishEvidence, teaching } from '../../test/authorized-read.ts';
import { factWriter } from '../../test/fact-writer.ts';
import { openAuthorizedRead, readAvailable, withinLearnerTransaction } from '../index.ts';

it('delivers authorized evidence on PGlite until a hold advances the authorization epoch', { timeout: 20_000 }, () => {
  const { learner, id, scope, fact, hold, withNote } = noteEvidence();
  const following = { mode: 'following' } as const;
  return withNote(teaching, async db => {
    const evidence = await db.tx(scope, tx => tx.withLearnerWrite(tick =>
      publishEvidence(tx, tick, 'note.summary', [fact])));
    const ref = { learner, type: evidence.slotType, key: evidence.slotKey };
    await db.snapshot(scope, async tx => {
      const read = await openAuthorizedRead(tx, actor);
      expect((await read.fact(id, following)).value).toBe('original');
      const slot = await read.slot(ref, following);
      expect(slot.outcome).toEqual({ kind: 'value', value: 'derived' });
      expect((await read.range(ref.type, {})).members).toEqual([slot]);
    });
    await db.tx(scope, async tx => {
      const read = await openAuthorizedRead(tx, actor);
      await factWriter(withinLearnerTransaction(db, tx), scope)([hold()], 2);
      await expect(readAvailable(() => read.fact(id, following))).rejects.toMatchObject({ reason: 'changed' });
      await expect(readAvailable(() => read.slot(ref, following))).rejects.toMatchObject({ reason: 'changed' });
      await expect(readAvailable(() => read.range(ref.type, {}))).rejects.toMatchObject({ reason: 'changed' });
    });
  }, false);
});

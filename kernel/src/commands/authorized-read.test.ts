import { expect, it } from 'vitest';
import { publishEvidence } from '../../test/authorized-read.ts';
import { factWriter } from '../../test/fact-writer.ts';
import { withLearnerDatabase } from '../../test/learner-database.ts';
import {
  factId, learnerId, openAuthorizedRead, readAvailable, withinLearnerTransaction, type Tick,
} from '../index.ts';
import { newUlid } from '../work/identity.ts';

it('delivers authorized evidence on PGlite until a hold advances the authorization epoch', { timeout: 20_000 }, () => {
  const learner = learnerId(newUlid());
  const id = factId(newUlid());
  const scope = { learner, purpose: 'storage' };
  const actor = { purpose: 'teaching', recipient: 'model', maySend: () => true } as const;
  const following = { mode: 'following' } as const;
  return withLearnerDatabase(learner, async db => {
    await factWriter(db, scope)([{
      kind: 'create', id, factType: 'note.entry', data: 'original', purpose: ['storage', 'teaching'],
    }], 1);
    const evidence = await db.tx(scope, tx => tx.withLearnerWrite(tick => publishEvidence(tx, tick, 'note.summary', [
      { kind: 'fact', id, mode: 'pinned', rev: 1, accessEpoch: '0' as Tick },
    ])));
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
      await factWriter(withinLearnerTransaction(db, tx), scope)([{
        kind: 'create', id: factId(newUlid()), factType: 'companion.memoryHold',
        data: { target: id, held: true }, purpose: ['storage'],
      }], 2);
      await expect(readAvailable(() => read.fact(id, following))).rejects.toMatchObject({ reason: 'changed' });
      await expect(readAvailable(() => read.slot(ref, following))).rejects.toMatchObject({ reason: 'changed' });
      await expect(readAvailable(() => read.range(ref.type, {}))).rejects.toMatchObject({ reason: 'changed' });
    });
  }, { postgres: false });
});

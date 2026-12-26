import { expect, expectTypeOf, it } from 'vitest';
import { actor, first, noteEvidence, publishEvidence, teaching } from '../../test/authorized-read.ts';
import { eraseFact } from '../../test/fact-writer.ts';
import { independentPgConnection, testDatabaseUrl } from '../../test/learner-database.ts';
import {
  derivationId, factId, openAuthorizedRead, revalidateManifest,
  type AuthorizedReadContext, type ManifestInput, type ReadContext, type Revision, type Tick,
} from '../index.ts';
import { authorizedReadBrand } from '../declarations/types.ts';
import type { Db, ReadTransaction } from '../db/types.ts';
import { newUlid } from '../work/identity.ts';
import { commandStorageRead, createCommandReadContext, FactNotFoundError, FactReadDeniedError } from './reads.ts';

const pg = it.skipIf(!testDatabaseUrl);
const { learner, id, scope, fact, hold, withNote } = noteEvidence();
const continued = { ...first, allowPureGrantContinuation: true };
const grant = (rev: number, purpose: string[]) => ({
  kind: 'set_purpose', id, expectedRev: rev as Revision, purpose,
} as const);

const snapshot = (db: Db, run: (read: AuthorizedReadContext<'teaching'>, tx: ReadTransaction) => Promise<void>,
  lockLearner = false) => db.snapshot(scope, async tx => run(await openAuthorizedRead(tx, actor), tx), { lockLearner });

pg('binds purpose and recipient to an epoch and proves every expansion before returning the head', () =>
  withNote(['storage'], async (db, write) => {
    await write([grant(1, teaching)], 2);
    await write([grant(2, [...teaching, 'background-research'])], 3);
    await db.snapshot(scope, async tx => {
      const read = await openAuthorizedRead(tx, actor);
      expectTypeOf(read).toEqualTypeOf<AuthorizedReadContext<'teaching'>>();
      expectTypeOf<ReadContext>().not.toMatchTypeOf<AuthorizedReadContext>();
      expectTypeOf<Omit<typeof read, typeof authorizedReadBrand>>().not.toMatchTypeOf<typeof read>();
      expect(read[authorizedReadBrand]).toBe(true);
      expect(read).toMatchObject({ purpose: 'teaching', recipient: 'model', authEpochTick: '3' });
      await expect(read.fact(id, first)).rejects.toMatchObject({ reason: 'purpose' });
      await expect(read.fact(id, continued)).resolves.toMatchObject({
        ref: { id, rev: 3 }, accessEpoch: '2', value: 'original',
      });
      await expect(read.fact(id, { ...continued, requirePurpose: 'workbook-assessment' }))
        .rejects.toMatchObject({ reason: 'purpose' });
      await expect(read.fact(id, { ...continued, rev: 4 as Revision })).rejects.toMatchObject({ reason: 'changed' });
      const held = await openAuthorizedRead(tx, { ...actor, maySend: f => f.ref.id !== id || f.ref.rev !== 3 });
      await expect(held.fact(id, continued)).rejects.toMatchObject({ reason: 'recipient' });
      const local = await openAuthorizedRead(tx, {
        purpose: 'storage', recipient: 'learner', maySend: () => true, allowPureGrantContinuation: true,
      });
      expect((await local.fact(id, first)).ref.rev).toBe(3);
      expect((await local.fact(id, { ...first, allowPureGrantContinuation: false })).ref.rev).toBe(1);
      const cmdRead = createCommandReadContext(tx, 'storage');
      expect((await cmdRead.fact(id, first)).ref.rev).toBe(1);
      for (const context of [read, cmdRead, { ...cmdRead }]) expect(commandStorageRead(context)).toBeUndefined();
    });
  }));

pg.each(['regrant', 'shrink', 'correct', 'all'] as const)('rejects a broken grant chain (%s)', kind =>
  withNote(teaching, async (db, write) => {
    if (kind === 'correct') {
      await write([{ kind: 'correct', id, expectedRev: first.rev, data: 'changed' }], 2);
      await write([{ kind: 'correct', id, expectedRev: 2 as Revision, data: 'original' }], 3);
    } else {
      const added = [...teaching, 'background-research'];
      await write([grant(1, kind === 'regrant' ? ['storage'] : kind === 'all' ? ['all'] : added)], 2);
      await write([grant(2, teaching)], 3);
    }
    await write([grant(3, ['all'])], 4);
    await snapshot(db, async read => {
      await expect(read.fact(id, continued)).rejects.toMatchObject({ reason: 'changed' });
      expect((await read.fact(id, first)).ref.rev).toBe(1);
    });
  }));

pg('MAN-654 batches adjacent fact witnesses without skipping a denial or reordering a slot failure', () =>
  withNote(teaching, async (db, write) => {
    const hidden = factId(newUlid());
    await write([{ kind: 'create', id: hidden, factType: 'note.entry', data: 'original', purpose: ['storage'] }], 2);
    const denied = { ...fact, id: hidden };
    const missing: ManifestInput = {
      kind: 'slot', mode: 'following', slotType: 'note.missing', slotKey: 'a', derivationId: derivationId(newUlid()),
    };
    await db.snapshot(scope, async tx => {
      const check = (...inputs: ManifestInput[]) => revalidateManifest(tx, {
        version: 1, learner, gatherTick: '2' as Tick, purpose: 'teaching', inputs,
      });
      expect(await check(fact, fact)).toEqual({ kind: 'valid', freshness: 'current' });
      expect(await check(fact, denied, missing))
        .toEqual({ kind: 'invalid', reason: 'Fact input changed or is denied' });
      expect(await check(fact, missing, denied)).toEqual({
        kind: 'invalid', reason: 'Derivation input is invalid or denied',
      });
    });
  }));

pg('checks the recipient on derived evidence and refuses a retracted pin', () =>
  withNote(teaching, async (db, write) => {
    const ref = { learner, type: 'note.summary', key: 'a' };
    await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
      const publish = (type: string, inputs: ManifestInput[]) => publishEvidence(tx, tick, type, inputs);
      const source = await publish(ref.type, [fact]);
      await publish('note.copy', [{ kind: 'slot', mode: 'pinned', ...source }]);
      const empty = await publish('note.empty', []);
      await publish('note.nested', [{ kind: 'slot', mode: 'pinned', ...empty }]);
      await publish('note.mixed', [fact, {
        kind: 'range', slotType: empty.slotType, scope: {}, watermark: tick,
        members: [{ slotKey: empty.slotKey, derivationId: empty.derivationId }],
      }]);
      await publish('note.absent', [{
        kind: 'range', slotType: 'note.unused', scope: {}, watermark: tick, members: [],
      }]);
    }));
    await snapshot(db, async (read, tx) => {
      const denied = await openAuthorizedRead(tx, { ...actor, maySend: () => false });
      for (const type of [ref.type, 'note.copy']) {
        const slot = await read.slot({ ...ref, type }, first);
        expect(slot.outcome).toEqual({ kind: 'value', value: 'derived' });
        expect((await read.range(type, {})).members).toEqual([slot]);
      }
      for (const [reader, type] of [
        [denied, ref.type], [denied, 'note.empty'], [read, 'note.nested'], [read, 'note.mixed'], [read, 'note.absent'],
      ] as const) {
        await expect(reader.slot({ ...ref, type }, first), type).rejects.toMatchObject({ reason: 'recipient' });
        await expect(reader.range(type, {}), type).rejects.toMatchObject({ reason: 'recipient' });
      }
    });
    await write([{ kind: 'retract', id, expectedRev: first.rev }], 2);
    await snapshot(db, read => expect(read.fact(id, continued)).rejects.toBeInstanceOf(FactReadDeniedError));
  }));

pg.each(['revoke', 'erase', 'edit'] as const)('fences a repeatable read across a concurrent %s', operation =>
  withNote(['storage'], async (db, write) => {
    await write([grant(1, teaching)], 2);
    await snapshot(db, async read => {
      expect((await read.fact(id, continued)).ref.rev).toBe(2);
      if (operation === 'erase') {
        await eraseFact(db, scope, id, 2);
      } else if (operation === 'edit') {
        await write([{ kind: 'correct', id, expectedRev: 2 as Revision, data: 'changed' }], 3);
      } else {
        await write([grant(2, ['storage'])], 3);
      }
      expect(read.authEpochTick).toBe('2');
      await expect(read.fact(id, continued)).rejects.toMatchObject({ reason: 'changed' });
    });
    await db.tx(scope, async tx => {
      const read = await openAuthorizedRead(tx, actor);
      const denial = operation === 'erase' ? FactNotFoundError : FactReadDeniedError;
      await expect(read.fact(id, continued)).rejects.toBeInstanceOf(denial);
    });
  }));

pg('cannot deliver from an old snapshot after a hold that leaves the target revision intact', () =>
  withNote(teaching, async (db, write) => {
    await snapshot(db, async read => {
      await write([hold()], 2);
      await expect(read.fact(id, first)).rejects.toMatchObject({ reason: 'changed' });
    });
  }));

pg('fails closed without waiting on its own connection and can use a learner-locked snapshot', () =>
  withNote(teaching, async db => {
    const single = await independentPgConnection(db);
    try {
      await snapshot(single, read => expect(read.fact(id, continued)).rejects.toMatchObject({ reason: 'changed' }));
      await snapshot(single, async read => {
        expect((await read.fact(id, continued)).ref.rev).toBe(1);
      }, true);
    } finally {
      await single.close();
    }
  }));

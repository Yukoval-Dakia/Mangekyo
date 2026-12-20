import { expect, expectTypeOf, it } from 'vitest';
import { publishEvidence } from '../../test/authorized-read.ts';
import { factWriter } from '../../test/fact-writer.ts';
import { independentPgConnection, testDatabaseUrl, withLearnerDatabase } from '../../test/learner-database.ts';
import {
  commandId, factId, learnerId, openAuthorizedRead,
  type AuthorizedReadContext, type ManifestInput, type ReadContext, type Revision, type Tick,
} from '../index.ts';
import { authorizedReadBrand } from '../declarations/types.ts';
import { eraseOriginal } from '../lifecycle.ts';
import { newUlid } from '../work/identity.ts';
import { commandStorageRead, createCommandReadContext, FactNotFoundError, FactReadDeniedError } from './reads.ts';

const pg = it.skipIf(!testDatabaseUrl);
const learner = learnerId(newUlid());
const scope = { learner, purpose: 'storage' };
const id = factId(newUlid());
const first = { mode: 'pinned', rev: 1 as Revision } as const;
const continued = { ...first, allowPureGrantContinuation: true };
const teaching = ['storage', 'teaching'];
const actor = { purpose: 'teaching', recipient: 'model', maySend: () => true } as const;
const create = (purpose = ['storage']) => ({
  kind: 'create', id, factType: 'note.entry', data: 'original', purpose,
} as const);
const grant = (rev: number, purpose: string[]) => ({
  kind: 'set_purpose', id, expectedRev: rev as Revision, purpose,
} as const);

pg('binds purpose and recipient to an epoch and proves every expansion before returning the head', () =>
  withLearnerDatabase(learner, async db => {
    const write = factWriter(db, scope);
    await write([create()], 1);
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
      expect(commandStorageRead(read)).toBeUndefined();
      expect(commandStorageRead(cmdRead)).toBeUndefined();
      expect(commandStorageRead({ ...cmdRead })).toBeUndefined();
    });
  }));

pg.each(['regrant', 'shrink', 'correct', 'all'] as const)('rejects a broken grant chain (%s)', kind =>
  withLearnerDatabase(learner, async db => {
    const write = factWriter(db, scope);
    await write([create(teaching)], 1);
    if (kind === 'correct') {
      await write([{ kind: 'correct', id, expectedRev: first.rev, data: 'changed' }], 2);
      await write([{ kind: 'correct', id, expectedRev: 2 as Revision, data: 'original' }], 3);
    } else {
      const added = [...teaching, 'background-research'];
      await write([grant(1, kind === 'regrant' ? ['storage'] : kind === 'all' ? ['all'] : added)], 2);
      await write([grant(2, teaching)], 3);
    }
    await write([grant(3, ['all'])], 4);
    await db.snapshot(scope, async tx => {
      const read = await openAuthorizedRead(tx, actor);
      await expect(read.fact(id, continued)).rejects.toMatchObject({ reason: 'changed' });
      expect((await read.fact(id, first)).ref.rev).toBe(1);
    });
  }));

pg('checks the recipient on derived evidence and refuses a retracted pin', () =>
  withLearnerDatabase(learner, async db => {
    const write = factWriter(db, scope);
    await write([create(teaching)], 1);
    const ref = { learner, type: 'note.summary', key: 'a' };
    const fact: ManifestInput = { kind: 'fact', id, ...first, accessEpoch: '0' as Tick };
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
    await db.snapshot(scope, async tx => {
      const read = await openAuthorizedRead(tx, actor);
      const denied = await openAuthorizedRead(tx, { ...actor, maySend: () => false });
      for (const type of [ref.type, 'note.copy']) {
        const slot = await read.slot({ ...ref, type }, first);
        expect(slot.outcome).toEqual({ kind: 'value', value: 'derived' });
        expect((await read.range(type, {})).members).toEqual([slot]);
      }
      for (const [reader, type] of [
        [denied, ref.type], [denied, 'note.empty'], [read, 'note.nested'], [read, 'note.mixed'], [read, 'note.absent'],
      ] as const) {
        await expect(reader.slot({ ...ref, type }, first)).rejects.toMatchObject({ reason: 'recipient' });
        await expect(reader.range(type, {})).rejects.toMatchObject({ reason: 'recipient' });
      }
    });
    await write([{ kind: 'retract', id, expectedRev: first.rev }], 2);
    await db.snapshot(scope, async tx => {
      const read = await openAuthorizedRead(tx, actor);
      await expect(read.fact(id, continued)).rejects.toBeInstanceOf(FactReadDeniedError);
    });
  }));

pg.each(['revoke', 'erase', 'edit'] as const)('fences a repeatable read across a concurrent %s', operation =>
  withLearnerDatabase(learner, async db => {
    const write = factWriter(db, scope);
    await write([create()], 1);
    await write([grant(1, teaching)], 2);
    await db.snapshot(scope, async tx => {
      const read = await openAuthorizedRead(tx, actor);
      expect((await read.fact(id, continued)).ref.rev).toBe(2);
      if (operation === 'erase') {
        await eraseOriginal(db, scope,
          { actor: 'learner', root: id, expectedRev: 2, requestId: commandId(newUlid()), confirmed: true },
          async () => ({ ids: [id], commandTypes: [] }), async () => {});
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
  withLearnerDatabase(learner, async db => {
    const write = factWriter(db, scope);
    await write([create(teaching)], 1);
    await db.snapshot(scope, async tx => {
      const read = await openAuthorizedRead(tx, actor);
      await write([{
        kind: 'create', id: factId(newUlid()), factType: 'companion.memoryHold',
        data: { target: id, held: true }, purpose: ['storage'],
      }], 2);
      await expect(read.fact(id, first)).rejects.toMatchObject({ reason: 'changed' });
    });
  }));

pg('fails closed without waiting on its own connection and can use a learner-locked snapshot', () =>
  withLearnerDatabase(learner, async db => {
    await factWriter(db, scope)([create(teaching)], 1);
    const single = await independentPgConnection(db);
    try {
      await single.snapshot(scope, async tx => {
        const read = await openAuthorizedRead(tx, actor);
        await expect(read.fact(id, continued)).rejects.toMatchObject({ reason: 'changed' });
      });
      await single.snapshot(scope, async tx => {
        const read = await openAuthorizedRead(tx, actor);
        expect((await read.fact(id, continued)).ref.rev).toBe(1);
      }, { lockLearner: true });
    } finally {
      await single.close();
    }
  }));

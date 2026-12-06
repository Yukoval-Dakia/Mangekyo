import { describe, expect, it } from 'vitest';
import { withLearnerDatabase } from '../../test/learner-database.ts';
import type { Db, DbTransaction } from '../db/types.ts';
import { derivationId, factId, learnerId, type FactId, type LearnerId, type Tick } from '../declarations/ids.ts';
import type { Json, JsonObject, Outcome, SlotRef } from '../declarations/types.ts';
import { erasePayloads } from '../work/payload-erasure.ts';
import {
  createCommandReadContext,
  InvalidReadRequestError,
  SlotReadError,
  type CommandReadWitness,
} from './reads.ts';

const learner = learnerId('01KFS4AAA00000000000000000');
const otherLearner = learnerId('01KFS4AAA00000000000000001');
const slotType = 'note.grade';

const makeId = (suffix: string) => `01KFS4AAA0000000000000${suffix.padStart(4, '0')}`;

async function insertFact(
  tx: DbTransaction,
  tick: Tick,
  id: FactId,
  purpose: readonly string[],
) {
  await tx.insert('facts', {
    learner_id: tx.learner,
    id,
    type: 'note.entry',
    current_rev: 1,
    access_epoch: 0,
    purpose: [...purpose],
    created_tick: tick,
    changed_tick: tick,
  });
  await tx.insert('fact_revs', {
    learner_id: tx.learner,
    fact_id: id,
    rev: 1,
    data: JSON.stringify({ text: 'evidence' }),
    purpose: [...purpose],
    sticky: false,
    kind: 'value',
    author: 'learner',
    command_id: id,
    tick,
  });
}

async function seedSlot(
  db: Db,
  targetLearner: LearnerId,
  params: {
    readonly type?: string;
    readonly key: string;
    readonly id: string;
    readonly purpose?: string;
    readonly scope?: JsonObject;
    readonly eligible?: boolean;
    readonly outcome: Outcome<Json>;
    readonly inputFactId?: FactId;
  },
) {
  const type = params.type ?? slotType;
  const purpose = params.purpose ?? 'teaching';
  const scope = params.scope ?? {};
  return db.tx({ learner: targetLearner }, (tx) =>
    tx.withLearnerWrite(async (tick) => {
      const inputs = params.inputFactId
        ? [{ kind: 'fact', id: params.inputFactId, rev: 1, accessEpoch: '0', mode: 'following' }]
        : [];
      const manifest = { version: 1, learner: targetLearner, purpose, gatherTick: tick, inputs };
      await tx.insert('derivations', {
        learner_id: targetLearner,
        id: params.id,
        slot_type: type,
        slot_key: params.key,
        deriver: 'note/grade',
        scope_keys: JSON.stringify(scope),
        value: JSON.stringify(params.outcome),
        lifecycle: 'effective',
        freshness: 'current',
        gather_tick: tick,
        effective_tick: tick,
        manifest: JSON.stringify(manifest),
        is_shadow: false,
      });
      await tx.insert('slot_state', {
        learner_id: targetLearner,
        slot_type: type,
        slot_key: params.key,
        current_id: params.id,
        last_id: params.id,
        changed_tick: tick,
        scope_keys: JSON.stringify(scope),
        evidence_eligible: params.eligible ?? false,
      });
      return tick;
    }),
  );
}

describe('createCommandReadContext slot() and range()', () => {
  it('reads effective value and unknown outcomes, enforces learner/purpose, and records witnesses', async () => {
    await withLearnerDatabase(learner, async (db) => {
      const fPublic = factId(makeId('0010'));
      const fPrivate = factId(makeId('0011'));
      const dValue = derivationId(makeId('0101'));
      const dUnknown = derivationId(makeId('0102'));
      const dPrivate = derivationId(makeId('0103'));

      await db.tx({ learner }, (tx) =>
        tx.withLearnerWrite(async (tick) => {
          await insertFact(tx, tick, fPublic, ['storage', 'teaching']);
          await insertFact(tx, tick, fPrivate, ['storage']);
        }),
      );
      await seedSlot(db, learner, {
        key: 'k-value',
        id: dValue,
        purpose: 'teaching',
        outcome: { kind: 'value', value: { score: 92 } },
        inputFactId: fPublic,
      });
      await seedSlot(db, learner, {
        key: 'k-unknown',
        id: dUnknown,
        purpose: 'teaching',
        outcome: { kind: 'unknown', reason: 'insufficient evidence' },
      });
      await seedSlot(db, learner, {
        key: 'k-private',
        id: dPrivate,
        purpose: 'storage',
        outcome: { kind: 'value', value: { note: 'storage-only' } },
        inputFactId: fPrivate,
      });
      await db.tx({ learner }, (tx) =>
        tx.insert('slot_state', {
          learner_id: learner,
          slot_type: slotType,
          slot_key: 'k-empty',
          current_id: null,
          scope_keys: '{}',
        }),
      );

      await db.snapshot({ learner }, async (tx) => {
        const witnesses: CommandReadWitness[] = [];
        const read = createCommandReadContext(tx, 'teaching', { onRead: (w) => witnesses.push(w) });

        const valueRef: SlotRef = { learner, type: slotType, key: 'k-value' };
        const valueSnap = await read.slot<{ score: number }>(valueRef, { mode: 'following' });
        expect(valueSnap).toEqual({
          id: dValue,
          slot: valueRef,
          outcome: { kind: 'value', value: { score: 92 } },
        });

        const pinnedSnap = await read.slot<{ score: number }>(valueRef, { mode: 'pinned' });
        const asofSnap = await read.slot<{ score: number }>(valueRef, { mode: 'asof' });
        expect(pinnedSnap.id).toBe(dValue);
        expect(asofSnap.id).toBe(dValue);

        const unknownRef: SlotRef = { learner, type: slotType, key: 'k-unknown' };
        const unknownSnap = await read.slot(unknownRef, { mode: 'following' });
        expect(unknownSnap).toEqual({
          id: dUnknown,
          slot: unknownRef,
          outcome: { kind: 'unknown', reason: 'insufficient evidence' },
        });

        expect(witnesses.map((w) => (w.kind === 'slot' ? [w.mode, w.snapshot.id] : w.kind))).toEqual([
          ['following', dValue],
          ['pinned', dValue],
          ['asof', dValue],
          ['following', dUnknown],
        ]);

        await expect(read.slot({ learner, type: slotType, key: 'missing' }, { mode: 'following' }))
          .rejects.toSatisfy((e: unknown) => e instanceof SlotReadError && e.reason === 'not_found');
        await expect(read.slot({ learner, type: slotType, key: 'k-empty' }, { mode: 'following' }))
          .rejects.toSatisfy((e: unknown) => e instanceof SlotReadError && e.reason === 'not_found');
        await expect(read.slot({ learner: otherLearner, type: slotType, key: 'k-value' }, { mode: 'following' }))
          .rejects.toSatisfy((e: unknown) => e instanceof SlotReadError && e.reason === 'learner_mismatch');
        await expect(read.slot({ learner, type: slotType, key: 'k-private' }, { mode: 'following' }))
          .rejects.toSatisfy((e: unknown) => e instanceof SlotReadError && e.reason === 'denied');
        await expect(read.slot(valueRef, { mode: 'bogus' as 'following' }))
          .rejects.toBeInstanceOf(InvalidReadRequestError);
      });
    }, { postgres: false });
  });

  it('refuses erased derivations across value IS NULL, tombstones, and erasePayloads', async () => {
    await withLearnerDatabase(learner, async (db) => {
      const fRoot = factId(makeId('0020'));
      const fTomb = factId(makeId('0021'));
      const dNull = derivationId(makeId('0201'));
      const dKeyTomb = derivationId(makeId('0202'));
      const dInputTomb = derivationId(makeId('0203'));
      const dFullErase = derivationId(makeId('0204'));

      await db.tx({ learner }, (tx) =>
        tx.withLearnerWrite(async (tick) => {
          await insertFact(tx, tick, fRoot, ['teaching']);
          await insertFact(tx, tick, fTomb, ['teaching']);
        }),
      );
      await seedSlot(db, learner, { key: 'k-null', id: dNull, outcome: { kind: 'value', value: 1 } });
      await seedSlot(db, learner, { key: 'k-tomb-key', id: dKeyTomb, outcome: { kind: 'value', value: 2 } });
      await seedSlot(db, learner, {
        key: 'k-tomb-input',
        id: dInputTomb,
        outcome: { kind: 'value', value: 3 },
        inputFactId: fTomb,
      });
      await seedSlot(db, learner, {
        key: 'k-full-erase',
        id: dFullErase,
        outcome: { kind: 'value', value: 4 },
        inputFactId: fRoot,
      });

      await db.tx({ learner }, (tx) =>
        tx.withLearnerWrite(async (tick) => {
          await tx.query('UPDATE derivations SET value = NULL WHERE learner_id = $1 AND id = $2', [learner, dNull]);
          await tx.insert('tombstones', [
            { learner_id: learner, id: 'k-tomb-key', kind: 'fact', generation: tick },
            { learner_id: learner, id: fTomb, kind: 'fact', generation: tick },
          ]);
          await erasePayloads(tx, [fRoot], tick);
        }),
      );

      await db.snapshot({ learner }, async (tx) => {
        const read = createCommandReadContext(tx, 'teaching');
        for (const key of ['k-null', 'k-tomb-key', 'k-tomb-input', 'k-full-erase']) {
          await expect(read.slot({ learner, type: slotType, key }, { mode: 'following' }))
            .rejects.toSatisfy((e: unknown) => e instanceof SlotReadError && e.reason === 'erased');
        }
      });
    }, { postgres: false });
  });

  it('reads range() filtered by slotType, scope, eligibility, learner, and skips erased/denied members with watermark', async () => {
    await withLearnerDatabase(learner, async (db) => {
      await db.query('INSERT INTO learners (id) VALUES ($1)', [otherLearner]);
      const fDenied = factId(makeId('0030'));
      await db.tx({ learner }, (tx) => tx.withLearnerWrite((tick) => insertFact(tx, tick, fDenied, ['storage'])));

      const scopeK = { knowledgePoint: 'K' };
      const dB = derivationId(makeId('0301'));
      const dA = derivationId(makeId('0302'));
      const dOtherScope = derivationId(makeId('0303'));
      const dIneligible = derivationId(makeId('0304'));
      const dErased = derivationId(makeId('0305'));
      const dDenied = derivationId(makeId('0306'));
      const dOtherType = derivationId(makeId('0307'));
      const dOtherLearner = derivationId(makeId('0308'));

      await seedSlot(db, learner, {
        key: 'b-unknown',
        id: dB,
        scope: { ...scopeK, extra: 1 },
        eligible: true,
        outcome: { kind: 'unknown', reason: 'pending' },
      });
      await seedSlot(db, learner, {
        key: 'a-value',
        id: dA,
        scope: scopeK,
        eligible: true,
        outcome: { kind: 'value', value: { score: 1 } },
      });
      await seedSlot(db, learner, {
        key: 'c-other-scope',
        id: dOtherScope,
        scope: { knowledgePoint: 'OTHER' },
        eligible: true,
        outcome: { kind: 'value', value: { score: 2 } },
      });
      await seedSlot(db, learner, {
        key: 'd-ineligible',
        id: dIneligible,
        scope: scopeK,
        eligible: false,
        outcome: { kind: 'value', value: { score: 3 } },
      });
      await seedSlot(db, learner, {
        key: 'e-erased',
        id: dErased,
        scope: scopeK,
        eligible: true,
        outcome: { kind: 'value', value: { score: 4 } },
      });
      await seedSlot(db, learner, {
        key: 'f-denied',
        id: dDenied,
        purpose: 'storage',
        scope: scopeK,
        eligible: true,
        outcome: { kind: 'value', value: { score: 5 } },
        inputFactId: fDenied,
      });
      await seedSlot(db, learner, {
        type: 'note.other',
        key: 'g-other-type',
        id: dOtherType,
        scope: scopeK,
        eligible: true,
        outcome: { kind: 'value', value: { score: 6 } },
      });
      await seedSlot(db, otherLearner, {
        key: 'h-other-learner',
        id: dOtherLearner,
        scope: scopeK,
        eligible: true,
        outcome: { kind: 'value', value: { score: 7 } },
      });

      const finalTick = await db.tx({ learner }, (tx) =>
        tx.withLearnerWrite(async (tick) => {
          await tx.query('UPDATE derivations SET value = NULL WHERE learner_id = $1 AND id = $2', [learner, dErased]);
          return tick;
        }),
      );

      await db.snapshot({ learner }, async (tx) => {
        const witnesses: CommandReadWitness[] = [];
        const read = createCommandReadContext(tx, 'teaching', { onRead: (w) => witnesses.push(w) });

        const range = await read.range(slotType, scopeK);
        expect(range).toEqual({
          watermark: finalTick,
          members: [
            { id: dA, slot: { learner, type: slotType, key: 'a-value' }, outcome: { kind: 'value', value: { score: 1 } } },
            { id: dB, slot: { learner, type: slotType, key: 'b-unknown' }, outcome: { kind: 'unknown', reason: 'pending' } },
          ],
        });

        const empty = await read.range(slotType, { knowledgePoint: 'NONE' });
        expect(empty).toEqual({ watermark: finalTick, members: [] });
        expect(witnesses).toEqual([
          { kind: 'range', slotType, scope: scopeK, snapshot: range },
          { kind: 'range', slotType, scope: { knowledgePoint: 'NONE' }, snapshot: empty },
        ]);
      });
    }, { postgres: false });
  });
});

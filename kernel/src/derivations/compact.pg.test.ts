import { describe, expect, it } from 'vitest';
import { factWriter } from '../../test/fact-writer.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../test/learner-database.ts';
import { withinLearnerTransaction } from '../db/learner.ts';
import type { Db } from '../db/types.ts';
import { commandId, derivationId, factId, learnerId, type DerivationId, type Revision } from '../declarations/ids.ts';
import { compactSupersededDerivations } from '../host-api.ts';
import { deletionWatermark, eraseOriginal } from '../lifecycle.ts';
import { requestWork } from '../work/demand.ts';
import { newUlid } from '../work/identity.ts';
import { parseManifest } from './manifest.ts';
import { createPropagationHooks } from './propagation.ts';
import { readCurrentSlotOutcome } from './revalidate.ts';
import { storeSettledValue } from './settled-value.ts';

const learner = learnerId(newUlid());
const scope = { learner, purpose: 'storage' };
const options = { learnerId: learner, keepRecentPerSlot: 1 };
const source = factId(newUlid());
const slotType = 'test.grade';
const deriver = 'grade/v1';
const hooks = createPropagationHooks([]);
const input = (id = source) => ({ kind: 'fact', id, rev: 1, accessEpoch: '0', mode: 'following' });
const note = (id = source) => ({
  kind: 'create', id, factType: 'note.entry', data: { text: id }, purpose: ['storage'],
} as const);

async function publish(db: Db, key: string, count: number, inputs: unknown[] = [input()], prior?: DerivationId) {
  const ids = Array.from({ length: count }, () => derivationId(newUlid()));
  for (const [i, id] of ids.entries()) {
    await db.tx(scope, tx => tx.withLearnerWrite(tick => storeSettledValue(tx, tick, {
      kind: 'publish', slotType, key, id, deriver, previous: ids[i - 1] ?? prior ?? null, scope: {},
      value: { kind: 'value', value: i },
      manifest: parseManifest({ version: 1, ...scope, gatherTick: tick, inputs }),
    }, hooks)));
  }
  return ids;
}

const history = async (db: Db, key: string) => (await db.query<{ id: string }>(
  'SELECT id FROM derivations WHERE learner_id=$1 AND slot_key=$2 ORDER BY gather_tick', [learner, key],
)).rows.map(row => row.id);
const read = (db: Db, key: string) => db.snapshot(scope, tx =>
  readCurrentSlotOutcome(tx, { learner, type: slotType, key }, deriver, scope.purpose));

async function rebuild(db: Db) {
  expect((await db.query(`SELECT rebuild_shadow(learner_id,id,generation) AS ok FROM work
    WHERE learner_id=$1 AND slot_type='kernel.projectionShadow' AND state='ready'`, [learner])).rows)
    .toEqual([{ ok: true }]);
}

describe.skipIf(!testDatabaseUrl)('MAN-677 derivation compaction', () => {
  it('prunes bounded batches, preserves slot reads and rebuilds across erasure and retraction', () =>
    withLearnerDatabase(learner, async db => {
      const erased = factId(newUlid()), withdrawn = factId(newUlid());
      const write = factWriter(db, scope);
      await write([note(), note(erased), note(withdrawn)], 1);
      await publish(db, erased, 1, [input(erased)]);
      await eraseOriginal(db, scope, {
        actor: 'learner', root: erased, expectedRev: 1, requestId: commandId(newUlid()), confirmed: true,
      }, async () => ({ ids: [erased], commandTypes: [] }), async () => {});
      await write([{ kind: 'retract', id: withdrawn, expectedRev: 1 as Revision }], 2);
      const grades = await publish(db, 'a', 5);
      const other = await publish(db, 'b', 2);
      const before = await read(db, 'a');
      expect(before).toMatchObject({ id: grades[4], outcome: { value: 4 } });
      const heads = async () => (await db.query('SELECT * FROM projection_head ORDER BY slot_key')).rows;
      const slots = async () => (await db.query('SELECT * FROM slot_state ORDER BY slot_type,slot_key')).rows;
      const original = [await heads(), await slots()];
      const watermark = await db.snapshot(scope, deletionWatermark);
      const compact = () => compactSupersededDerivations(db, { ...options, batchLimit: 2 });
      for (const n of [2, 1, 0]) {
        expect(await compact()).toEqual({ prunedDerivations: n, prunedDependencies: 2 * n, keptActive: 3 });
      }
      expect(await history(db, 'a')).toEqual(grades.slice(-2));
      expect(await history(db, 'b')).toEqual(other);
      expect([await heads(), await slots()]).toEqual(original);
      expect(await read(db, 'a')).toEqual(before);
      const edges = async () => (await db.query(`SELECT output_key,role,input_key FROM dependency
        WHERE build_id=(SELECT shadow_build FROM learners WHERE id=$1) ORDER BY output_key,role`, [learner])).rows;
      const retained = await edges();
      expect(retained).toHaveLength(8);
      await rebuild(db);
      expect(await edges()).toEqual(retained);
      expect(await read(db, 'a')).toEqual(before);
      expect(await read(db, erased)).toBeUndefined();
      expect(await db.snapshot(scope, deletionWatermark)).toBe(watermark);
      expect((await db.query('SELECT id FROM tombstones WHERE kind=\'fact\'')).rows).toEqual([{ id: erased }]);
      const rebuilt = (await db.query(`SELECT slot_key,derivation_id FROM projection_head
        WHERE build_id=(SELECT shadow_build FROM learners WHERE id=$1) ORDER BY slot_key`, [learner])).rows;
      expect(rebuilt).toEqual([
        { slot_key: 'a', derivation_id: grades[4] }, { slot_key: 'b', derivation_id: other[1] },
      ]);
      expect((await db.query(`SELECT object_id,lifecycle FROM object_head
        WHERE object_id IN ($1,$2) AND build_id=(SELECT shadow_build FROM learners WHERE id=$3)`,
      [erased, withdrawn, learner])).rows).toEqual([{ object_id: withdrawn, lifecycle: 'retracted' }]);
      expect((await db.query(`SELECT tick FROM change_set JOIN learners ON (id,shadow_build)=(learner_id,build_id)
        WHERE change_kind='gap' AND source_kind='coverage' AND tick=projection_floor AND tick>$1`,
      [watermark])).rowCount).toBe(1);
    }));

  it('protects sealed work, range members, effects, proposals, projection heads and unindexed pins', () =>
    withLearnerDatabase(learner, async db => {
      await factWriter(db, scope)([note()], 1);
      const [head] = await publish(db, 'a', 1);
      await rebuild(db); // The rebuilt head has its own scope and survives later publications.
      const ids = await publish(db, 'a', 12, [input()], head);
      const [seal, member, started, unknown, proposed, pinned, factPin, dead] = ids;
      const pin = { kind: 'slot', slotType, slotKey: 'a', mode: 'pinned', derivationId: pinned };
      const [consumer] = await publish(db, 'consumer', 1, [pin]);
      const receipt = note(factId(newUlid()));
      await factWriter(db, scope)([{ ...receipt, data: { extraction: { derivationId: factPin! } } }], 2);
      await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
        await tx.query('DELETE FROM dependency WHERE learner_id=$1 AND output_key=$2', [learner, consumer!]);
        const work = await requestWork(tx, tick, { slotType, slotKey: 'a', deriver });
        const range = { kind: 'range', slotType, scope: {}, watermark: tick,
          members: [{ slotKey: 'a', derivationId: member }] };
        await tx.query('UPDATE work SET gather=$2,gather_manifest=$3 WHERE id=$1', [
          work.workId, JSON.stringify({ id: seal }), JSON.stringify({ ...scope, inputs: [range] }),
        ]);
        for (const [state, id] of [['started', started], ['unknown', unknown]] as const) {
          await tx.insert('effects', {
            learner_id: learner, owner_kind: 'derivation', owner_id: id!, step_key: '1', label: 'test',
            input_digest: 'digest', state, started_tick: tick,
          });
        }
        const id = newUlid();
        await tx.insert('commands', { learner_id: learner, id, type: 'test', input: '{}', state: 'proposed' });
        await tx.insert('proposals', {
          learner_id: learner, command_id: id, input: '{}', source_derivation_id: proposed!,
          state: 'pending', created_tick: tick,
        });
      }));
      expect(await compactSupersededDerivations(db, { learnerId: learner }))
        .toEqual({ prunedDerivations: 1, prunedDependencies: 2, keptActive: 10 });
      expect(await history(db, 'a')).toEqual([head, ...ids.filter(id => id !== dead)]);
      expect(await read(db, 'consumer')).toMatchObject({ id: consumer });
    }));

  it('limits failed history per learner and rolls back a batch if a new work reference wins the lock', () =>
    withLearnerDatabase(learner, async db => {
      const other = learnerId(newUlid());
      const ids = Array.from({ length: 5 }, () => newUlid());
      await db.query('INSERT INTO learners(id) VALUES ($1)', [other]);
      for (const owner of [learner, other]) {
        await db.tx({ learner: owner }, async tx => {
          for (const id of ids) {
            await tx.withLearnerWrite(async tick => {
              await tx.insert('derivations', {
                learner_id: owner, id, slot_type: slotType, slot_key: 'failed', scope_keys: '{}', deriver,
                lifecycle: 'failed', freshness: 'current', gather_tick: tick, is_shadow: id === ids[4],
                manifest: JSON.stringify({ version: 1, learner: owner, purpose: 'storage', gatherTick: tick,
                  inputs: [input()] }),
              });
            });
          }
          await tx.withLearnerWrite(async tick => {
            await tx.insert('slot_state', {
              learner_id: owner, slot_type: slotType, slot_key: 'failed', scope_keys: '{}', last_id: ids[0]!,
            });
            await requestWork(tx, tick, { slotType, slotKey: 'failed', deriver });
          });
        });
      }
      const race: Db = {
        ...db,
        async tx(context, run) {
          await db.query(`UPDATE work SET gather=jsonb_build_object('id',$2::text)
            WHERE learner_id=$1 AND slot_key='failed'`, [learner, ids[2]!]);
          return db.tx(context, run);
        },
      };
      await expect(compactSupersededDerivations(race, options)).rejects.toThrow();
      expect(await history(db, 'failed')).toEqual(ids);
      expect(await compactSupersededDerivations(db, options))
        .toEqual({ prunedDerivations: 1, prunedDependencies: 2, keptActive: 2 });
      expect(await history(db, 'failed')).toEqual([ids[0], ...ids.slice(2)]);
      expect((await db.query('SELECT id FROM derivations WHERE learner_id=$1', [other])).rowCount).toBe(5);
      expect((await db.query('SELECT 1 FROM dependency WHERE learner_id=$1', [other])).rowCount).toBe(8);
      await expect(compactSupersededDerivations(db, { ...options, batchLimit: 513 })).rejects.toThrow(RangeError);
      await expect(compactSupersededDerivations(db, { ...options, keepRecentPerSlot: 0 })).rejects.toThrow(RangeError);
    }));

  it('rolls back both deletes and the replay floor, and refuses a concurrent shadow build', () =>
    withLearnerDatabase(learner, async db => {
      await factWriter(db, scope)([note()], 1);
      const ids = await publish(db, 'a', 3);
      await db.tx(scope, async tx => {
        await tx.query(`SELECT pg_advisory_xact_lock(7264042,
          hashtext(jsonb_build_array(current_schema(),$1::text,'shadow')::text))`, [learner]);
        await expect(compactSupersededDerivations(db, options)).rejects.toThrow();
      });
      await expect(db.tx(scope, async tx => {
        await compactSupersededDerivations(withinLearnerTransaction(db, tx), options);
        throw Error('abort');
      })).rejects.toThrow('abort');
      expect(await history(db, 'a')).toEqual(ids);
      expect((await db.query('SELECT projection_floor FROM learners')).rows).toEqual([{ projection_floor: '0' }]);
      expect(await compactSupersededDerivations(db, options))
        .toEqual({ prunedDerivations: 1, prunedDependencies: 2, keptActive: 1 });
    }));
});

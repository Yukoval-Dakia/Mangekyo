import { expect, it } from 'vitest';
import { z } from 'zod';
import { noteModule } from '../../test/commands/fixture.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../test/learner-database.ts';
import { createCommandHandler } from '../commands/handle.ts';
import { snapshotFactReaders } from '../commands/reads.ts';
import { withinLearnerTransaction } from '../db/learner.ts';
import type { Db } from '../db/types.ts';
import { defineCommand } from '../declarations/define.ts';
import { commandId, factId, learnerId, type Revision } from '../declarations/ids.ts';
import { EXTERNAL_SOURCE_DENIAL_LABEL, externalSourceDenialOwner } from '../external-source-guard.ts';
import { eraseOriginal } from '../lifecycle.ts';
import { recordLocalRead } from '../work/effects.ts';
import { newUlid } from '../work/identity.ts';
import { relayPending, type WorkRef } from '../work/index.ts';
import { backfillCatalog } from './catalog.ts';
import { shadowSlot, tables } from './capture.ts';

const learner = learnerId(newUlid());
const id = factId(newUlid());
const note = noteModule(['storage', 'teaching']);
const change = defineCommand({
  type: 'note.purpose', destructive: true, schema: z.object({ rev: z.number(), purpose: z.array(z.string()) }),
  write: (_, input) => [{ kind: 'set_purpose', id, expectedRev: input.rev as Revision, purpose: input.purpose }],
});
const modules = [{ ...note, commands: new Map(note.commands).set(change.type, change) }];
const record = {
  learner, actor: 'learner', purpose: 'storage', type: 'note.record', id: commandId(newUlid()), input: { id, text: 'private-original' },
} as const;
const rebuild = async (db: Db, ref: WorkRef) =>
  (await db.query<{ ok: boolean }>('SELECT rebuild_shadow($1,$2,$3) ok', [ref.learner, ref.workId, ref.generation])).rows[0]!.ok;
async function pending(db: Db) {
  const started: WorkRef[] = [];
  await relayPending(db, async ref => { started.push(ref); }, { deriver: shadowSlot });
  expect(started).toHaveLength(1);
  return started[0]!;
}

it.skipIf(!testDatabaseUrl)('replays the retained ledger once, fences stale deliveries and never restores erased identities', () =>
  withLearnerDatabase(learner, async db => {
    const interrupted = createCommandHandler(db, { modules, hooks: { onFactsChanged: async () => { throw Error('abort'); } } });
    await expect(interrupted(record)).rejects.toThrow('abort');
    for (const table of ['facts', 'work_outbox', 'change_set']) expect((await db.query('SELECT * FROM ' + table)).rows).toEqual([]);
    const run = createCommandHandler(db, { modules, hooks: { onFactsChanged: async () => {} } });
    await Promise.all([run(record), run(record)]);
    const old = await pending(db);
    const write = (type: string, input: Record<string, string | number | string[]>) =>
      run({ ...record, id: commandId(newUlid()), type, input });
    await write('note.correct', { id, rev: 1, text: 'private-replacement' });
    await write('note.correct', { id, rev: 2, text: record.input.text });
    await write('note.purpose', { rev: 3, purpose: ['storage'] });
    await write('note.purpose', { rev: 4, purpose: ['storage', 'teaching'] });
    const changes = async () => (await db.query<{ change_id: string; change_kind: string; new_epoch: string }>(
      'SELECT c.* FROM change_set c JOIN learners l ON (l.id,l.shadow_build)=(c.learner_id,c.build_id) ORDER BY tick,ordinal',
    )).rows;
    const before = await changes();
    expect(before.map(row => row.change_kind)).toEqual([
      'create', 'receipt', 'correction', 'receipt', 'correction', 'receipt', 'revoke', 'receipt', 'grant', 'receipt',
    ]);
    expect(before[6]).toMatchObject({ old_epoch: '0', new_epoch: '1', old_version: '3', new_version: '4' });
    expect(before[8]).toMatchObject({ old_epoch: '1', new_epoch: '2', new_purposes: ['storage', 'teaching'] });
    expect(JSON.stringify(before)).not.toContain('private-');
    const latest = await pending(db);
    expect(await rebuild(db, { ...latest, learner: newUlid() })).toBe(false);
    expect(await rebuild(db, old)).toBe(false);
    const advance = async (...keys: string[]) => (await db.query<{ ok: boolean }>(
      'SELECT advance_shadow($1,$2,$3,1,$4) ok', [learner, latest.workId, latest.generation, keys],
    )).rows[0]!.ok;
    const ids = before.map(row => row.change_id);
    expect(await advance(ids[1]!)).toBe(false);
    expect((await Promise.all([advance(ids[0]!), advance(ids[0]!)])).sort()).toEqual([false, true]);
    expect(await advance(...ids.slice(1, 5))).toBe(true);
    expect(await advance(ids[7]!)).toBe(false);
    await db.tx({ learner }, async tx => {
      await tx.query('SAVEPOINT before_publish');
      await tx.query('SELECT rebuild_shadow($1,$2,$3)', [learner, latest.workId, latest.generation]);
      await tx.query('ROLLBACK TO before_publish');
    });
    for (const table of tables) await db.query('DELETE FROM ' + table + ' WHERE learner_id=$1', [learner]);
    expect((await Promise.all([rebuild(db, latest), rebuild(db, latest)])).sort()).toEqual([false, true]);
    expect(await rebuild(db, latest)).toBe(false);
    expect(await changes()).toEqual(before.map(row => ({ ...row, build_id: '2' })));
    expect((await db.query('SELECT clock,active_build FROM learners')).rows).toEqual([{ clock: '5', active_build: null }]);
    await db.snapshot({ learner }, async tx => {
      const queries: string[] = [];
      const readers = snapshotFactReaders({ ...tx, query: (sql, args) => {
        queries.push(sql);
        return tx.query(sql, args);
      } });
      const read = readers('teaching', () => true);
      const pins = [1, 2, 4].map(rev => ({ id, rev: rev as Revision, mode: 'pinned' as const }));
      await read.preloadPinned(pins);
      await expect(read.fact(id, pins[0]!)).resolves.toMatchObject({ value: { text: record.input.text } });
      await expect(read.fact(id, pins[2]!)).rejects.toMatchObject({ reason: 'purpose' });
      await expect(readers('teaching', () => false).fact(id, pins[1]!)).rejects.toMatchObject({ reason: 'recipient' });
      expect(queries).toHaveLength(1);
    });
    await eraseOriginal(db, { learner }, { actor: 'learner', root: id, expectedRev: 5, requestId: commandId(newUlid()), confirmed: true },
      async () => ({ ids: [id], commandTypes: [] }), async () => {});
    expect(await rebuild(db, await pending(db))).toBe(true);
    await backfillCatalog(db, { learner });
    expect((await changes()).map(row => row.change_kind)).toEqual(['erase', 'gap']);
    for (const table of tables) expect(JSON.stringify((await db.query('SELECT * FROM ' + table)).rows)).not.toContain(id);
    await expect(run({ ...record, id: commandId(newUlid()) })).rejects.toThrow();
  }));

it.skipIf(!testDatabaseUrl)('retains the write order, hold target and correction part across a same-tick rebuild', () =>
  withLearnerDatabase(learner, async db => {
    const [correction, hold] = [newUlid(), newUlid()].sort();
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      const publish = (key: string) => tx.insert('derivations', {
        learner_id: learner, id: key, slot_type: 'example', slot_key: 'key', deriver: 'test', scope_keys: '{}',
        lifecycle: 'effective', freshness: 'current', gather_tick: tick, effective_tick: tick, manifest: '{}',
      });
      await publish('z');
      const pair = [
        { id: hold!, type: 'companion.memoryHold', data: { target: id, held: true } },
        { id: correction!, type: 'activity.workbookCorrection', data: { itemId: 'item-7' } },
      ];
      for (const fact of pair) {
        await tx.insert('facts', {
          learner_id: learner, id: fact.id, type: fact.type, current_rev: 1, created_tick: tick, changed_tick: tick,
        });
        await tx.insert('fact_revs', {
          learner_id: learner, fact_id: fact.id, rev: 1, tick, kind: 'value', author: 'learner', command_id: record.id,
          purpose: ['storage'], sticky: false, data: JSON.stringify(fact.data),
        });
      }
      await tx.query("UPDATE derivations SET selection_ended_tick=$1,lifecycle='superseded' WHERE id='z'", [tick]);
      await tx.insert('commands', {
        learner_id: learner, id: record.id, type: record.type, input: '{}', state: 'done', tick,
      });
      await publish('a');
      await tx.query("UPDATE derivations SET invalidated_tick=$1,lifecycle='stale' WHERE id='a'", [tick]);
    }));
    const rows = async () => (await db.query<Record<string, unknown>>(
      `SELECT c.* FROM change_set c JOIN learners l
       ON (l.id,l.shadow_build)=(c.learner_id,c.build_id) WHERE l.id=$1 ORDER BY tick,ordinal`, [learner],
    )).rows;
    const initial = await rows();
    expect(initial).toMatchObject([
      { change_kind: 'effective' }, { change_kind: 'create' }, { change_kind: 'hold', scope_key: id },
      { change_kind: 'correction', part_id: 'item-7' }, { change_kind: 'superseded' }, { change_kind: 'receipt' },
      { change_kind: 'effective' }, { change_kind: 'invalidated' },
    ]);
    const work = await pending(db);
    await db.query('DELETE FROM change_set WHERE learner_id=$1', [learner]);
    expect(await rebuild(db, work)).toBe(true);
    expect(await rows()).toEqual(initial.map(row => ({ ...row, build_id: '2' })));
    await db.query('SELECT discard_shadow($1,1)', [learner]);
    expect(await rows()).toEqual(initial.map(row => ({ ...row, build_id: '2' })));
  }));

it.skipIf(!testDatabaseUrl)('tracks selection continuity and remote denials even with unchanged storage purpose', () =>
  withLearnerDatabase(learner, async db => {
    const stamp = async () => (await db.query('SELECT auth_changed_tick FROM learners')).rows[0];
    const select = async (rev: number, since: number, recipient?: string) => {
      await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
        if (rev === 1) await tx.insert('facts', {
          learner_id: learner, id, type: 'capture.externalSelection', current_rev: rev, created_tick: tick, changed_tick: tick,
        });
        else await tx.query('UPDATE facts SET current_rev=$1,changed_tick=$2 WHERE id=$3', [rev, tick, id]);
        const recipients = recipient ? [{ id: recipient, purpose: 'teaching' }] : [];
        const continuity = recipient ? [
          { id: learner, purpose: 'storage', sinceEpoch: String(since) },
          { ...recipients[0], sinceEpoch: String(rev) },
        ] : [];
        const data = { id, root: { kind: 'page', id: 'page' }, preset: 'learning', active: !!recipient, recipients, continuity };
        await tx.insert('fact_revs', {
          learner_id: learner, fact_id: id, rev, tick, kind: 'value', author: 'learner', command_id: newUlid(),
          write_kind: rev === 1 ? 'create' : 'correct', purpose: ['storage'], sticky: false, data: JSON.stringify(data),
        });
      }));
      expect(await stamp()).toEqual({ auth_changed_tick: String(rev) });
    };
    await select(1, 1, 'teacher');
    await select(2, 1, 'other');
    await select(3, 1);
    await select(4, 4, 'teacher');
    const ownerId = externalSourceDenialOwner(id, '4');
    const deny = (store = db) => recordLocalRead(store, {
      learner, ownerId, ownerKind: 'session', stepKey: 'root', label: EXTERNAL_SOURCE_DENIAL_LABEL, input: { selectionId: id },
    }, async () => 'denied', async () => {});
    await expect(db.tx({ learner }, async tx => {
      await deny(withinLearnerTransaction(db, tx));
      throw Error('rollback denial');
    })).rejects.toThrow('rollback denial');
    expect(await stamp()).toEqual({ auth_changed_tick: '4' });
    await deny();
    await deny();
    expect(await stamp()).toEqual({ auth_changed_tick: '5' });
    const signals = async () => (await db.query<{ change_kind: string }>(
      "SELECT * FROM change_set WHERE source_kind IN ('selection','denial') ORDER BY tick,ordinal",
    )).rows;
    const before = await signals();
    expect(before.map(row => row.change_kind)).toEqual([
      'grant', 'grant', 'revoke', 'grant', 'revoke', 'revoke', 'grant', 'grant', 'revoke',
    ]);
    expect(before[2]).toMatchObject({ scope_key: '["teacher", "teaching"]', old_epoch: '1', new_epoch: '2' });
    expect(before[3]).toMatchObject({ scope_key: '["other", "teaching"]', new_purposes: ['teaching'] });
    expect(before[8]).toMatchObject({ source_key: ownerId, part_id: 'root', tick: '5' });
    const work = await pending(db);
    await db.query('DELETE FROM change_set WHERE learner_id=$1', [learner]);
    expect(await rebuild(db, work)).toBe(true);
    expect(await signals()).toEqual(before.map(row => ({ ...row, build_id: '2' })));
  }));

it.skipIf(!testDatabaseUrl)('excludes overlapping membership intervals per build under concurrent writes', () =>
  withLearnerDatabase(learner, async db => {
    const add = (start: number, end: number | null, build = 1) => db.query(
      `INSERT INTO scope_member(learner_id,build_id,changed_tick,scope_id,slot_type,slot_key,valid_from_tick,
        valid_to_tick,eligible,eligibility_tick,member_changed_tick,scope_version)
        VALUES($1,$2,0,'scope','slot','member',$3,$4,true,0,0,1)`, [learner, build, start, end],
    );
    await add(0, 4);
    await add(4, 8);
    await add(0, null, 2);
    await expect(add(-1, 0)).rejects.toMatchObject({ code: '23514' });
    await expect(add(2, 5)).rejects.toMatchObject({ code: '23P01' });
    await expect(add(7, null)).rejects.toMatchObject({ code: '23P01' });
    await expect(db.query('UPDATE scope_member SET valid_to_tick=6 WHERE valid_to_tick=4')).rejects.toMatchObject({ code: '23P01' });
    const race = await Promise.allSettled([add(8, 12), add(10, null)]);
    expect(race.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    await expect(db.query('UPDATE scope_member SET extractor_version=0')).rejects.toMatchObject({ code: '23514' });
  }));

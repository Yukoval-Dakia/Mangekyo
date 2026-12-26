import { testDatabaseUrl, withLearnerDatabase } from './learner-database.ts';
import { aroundEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/types.ts';
import { commandId, factId, learnerId } from '../src/declarations/ids.ts';
import { createCommandHandler } from '../src/commands/handle.ts';
import { createBusScope } from '../src/bus.ts';
import type { FactSnapshot } from '../src/declarations/types.ts';
import {
  createAuthorizedFactReader, createCommandReadContext, InvalidReadRequestError,
  isFactUneditedCompanionDraft, listReadableFactRefs,
} from '../src/commands/reads.ts';
import { canonicalJsonString } from '../src/commands/canonical.ts';
import { noteModule } from './commands/fixture.ts';

export function invariants(postgres = false) {
  const suite = postgres && !testDatabaseUrl ? describe.skip : describe;
  suite(postgres ? 'PostgreSQL invariants' : 'PGlite invariants', () => {
    let db: Db;
    const key = (n: number) => '01KFS4AAA000000000000000' + String(n).padStart(2, '0');
    const learner = learnerId(key(0)), id = factId(key(1)), second = factId(key(4));
    const request = { learner, id: commandId(key(2)), type: 'note.record', input: { id, text: 'original' },
      actor: 'learner' as const, purpose: 'storage' };
    const agent = { ...request, actor: 'companion' as const };
    const hooks = { onFactsChanged: async () => {} };
    const handle = () => createCommandHandler(db, { modules: [noteModule()], hooks });
    const clock = async () => (await db.query('SELECT clock::text FROM learners')).rows;
    const correct = (n: number, rev: number, text: string) =>
      ({ ...request, type: 'note.correct', id: commandId(key(n)), input: { id, text, rev } });
    aroundEach(run => withLearnerDatabase(learner, async database => {
      db = database;
      await run();
    }, { postgres, max: 8 }));
    it.each(['record', 'proposal'])('replays a %s once and rejects changed identity', async kind => {
      const proposal = kind === 'proposal';
      if (proposal) await handle()(request);
      const command = proposal ? { ...correct(3, 1, 'AI'), actor: agent.actor } : request;
      const submit = () => handle()(command);
      const receipts = postgres
        ? await Promise.all(Array.from({ length: 8 }, submit))
        : [await submit(), await submit()];
      expect(receipts[0]?.state).toBe(proposal ? 'proposed' : 'done');
      for (const receipt of receipts) expect(receipt).toEqual(receipts[0]);
      const change = proposal ? { actor: request.actor } : { input: { id, text: 'different' } };
      await expect(handle()({ ...command, ...change })).rejects.toMatchObject({ kind: 'duplicate_command' });
      expect((await db.query('SELECT purpose FROM fact_revs')).rows).toEqual([{ purpose: ['storage'] }]);
      expect((await db.query('SELECT * FROM proposals')).rows).toHaveLength(proposal ? 1 : 0);
      if (proposal) return;
      expect(await clock()).toEqual([{ clock: '1' }]);
      expect(await createCommandHandler(db, { modules: [], hooks })(request)).toEqual(receipts[0]);
      await handle()({ ...request, id: commandId(key(3)), input: { id: second, text: 'original' } });
      expect((await db.query('SELECT * FROM facts')).rows).toHaveLength(2);
    });
    it('projects authorized results and reopens every witness with the bound command identity', async () => {
      await handle()(request);
      await handle()({ ...request, id: commandId(second), input: { id: second, text: 'private value' } });
      const actor = { actor: 'companion', purpose: 'storage', maySend: () => true, defaultPreset: 'type',
        presets: new Map([['type', (fact: FactSnapshot) => fact.type]]) } as const;
      const bus = createBusScope({ db, learner }, actor, handle());
      const initial = await bus.query({ types: ['note.entry'] });
      expect(initial.items).toEqual(['note.entry', 'note.entry']);
      expect(JSON.stringify(initial)).not.toContain('private value');
      const [first, next] = initial.witnesses;
      if (!first || !next) throw new Error('Missing witnesses');
      const pinned = { ...first, mode: 'pinned' } as const;
      await handle()(correct(5, 1, 'v2'));
      for (const ref of [first, { ...pinned, type: 'other.type' }]) {
        await expect(bus.resolve([next, ref], 'type'), ref.type).rejects.toMatchObject({ reason: 'changed' });
      }
      expect((await bus.resolve([next, pinned], 'type')).witnesses).toEqual([next, pinned]);
      await db.snapshot({ learner }, async tx => {
        const filtered = createBusScope(tx, { ...actor, maySend: fact => fact.ref.id === second });
        expect((await filtered.query({ types: ['note.entry'], limit: 1 })).witnesses).toEqual([next]);
        await expect(filtered.resolve([next, pinned], 'type')).rejects.toMatchObject({ reason: 'recipient' });
        await expect(filtered.resolve(Array(9).fill(next), 'type')).rejects.toThrow('eight');
        await expect(filtered.resolve([next], 'unknown')).rejects.toThrow('preset');
      });
      // A different recipient or purpose cannot borrow the prior read's authority.
      for (const [owner, profile, reason] of [
        [learner, { ...actor, purpose: 'teaching' }, 'purpose'], [learnerId(second), actor, 'recipient'],
      ] as const) {
        await db.snapshot({ learner: owner }, tx =>
          expect(createBusScope(tx, profile).resolve([next], 'type')).rejects.toMatchObject({ reason }));
      }
      const spoofed = { ...correct(6, 2, 'edited'), learner: learnerId(second), purpose: 'teaching' };
      const receipt = await bus.mutate(spoofed);
      expect(receipt.state).toBe('proposed');
      expect((await db.query('SELECT learner_id,input FROM commands WHERE id=$1', [spoofed.id])).rows)
        .toEqual([{ learner_id: learner, input: { actor: 'companion', purpose: 'storage', input: spoofed.input } }]);
      await db.query('UPDATE facts SET access_epoch=access_epoch+2 WHERE learner_id=$1 AND id=$2', [learner, id]);
      await expect(bus.resolve([next, pinned], 'type')).rejects.toMatchObject({ reason: 'changed' });
      await db.query('UPDATE facts SET retracted_rev=current_rev WHERE learner_id=$1 AND id=$2', [learner, second]);
      await expect(bus.resolve([next], 'type')).rejects.toMatchObject({ reason: 'retracted' });
    });
    it('preserves old content, sticky ownership and rejects competing corrections', async () => {
      const [original] = (await handle()(request)).wrote;
      if (!original) throw new Error('Missing original revision');
      expect(original.rev).toBe(1);
      const results = await Promise.allSettled([3, 4].map(n => handle()(correct(n, 1, 'mine'))));
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.find(r => r.status === 'rejected')?.reason).toMatchObject({ kind: 'revision_conflict' });
      expect((await db.query('SELECT current_rev,sticky FROM facts')).rows).toEqual([{ current_rev: 2, sticky: true }]);
      const pin = () => db.tx({ learner }, tx =>
        createCommandReadContext(tx, request.purpose).fact(id, { mode: 'pinned', rev: original.rev }));
      expect((await pin()).value).toEqual({ text: 'original' });
      await db.query("UPDATE facts SET purpose='{}' WHERE learner_id=$1", [learner]);
      await expect(pin()).rejects.toMatchObject({ reason: 'purpose' });
    });
    it('allows a companion to revise its own draft until the learner edits it', async () => {
      const revise = (n: number, target: typeof id, rev: number) => handle()({
        ...agent, type: 'note.revise', id: commandId(key(n)), input: { id: target, text: 'revision', rev },
      });
      await handle()(agent);
      expect((await revise(3, id, 1)).wrote[0]?.rev).toBe(2);
      await handle()(correct(4, 2, 'my edit'));
      await expect(revise(5, id, 3)).rejects.toThrow('unedited companion');
      const own = factId(key(6));
      await handle()({ ...request, id: commandId(key(7)), input: { id: own, text: 'learner' } });
      await expect(revise(8, own, 1)).rejects.toThrow('unedited companion');
    });
    it('isolates companion draft state and fact index by purpose and recipient', async () => {
      const draft = factId(key(10)), other = factId(key(11));
      for (const [n, id, text] of [[12, draft, 'draft'], [13, other, 'other']] as const) {
        await handle()({ ...agent, id: commandId(key(n)), input: { id, text } });
      }
      await db.snapshot({ learner }, async tx => {
        const storage = createCommandReadContext(tx, 'storage');
        const teaching = createCommandReadContext(tx, 'teaching');
        const denied = createAuthorizedFactReader(tx, 'storage', fact => fact.ref.id !== draft);
        const allowed = createAuthorizedFactReader(tx, 'storage', fact => fact.ref.id === draft);
        expect(await isFactUneditedCompanionDraft(storage, draft)).toBe(true);
        expect(await isFactUneditedCompanionDraft(teaching, draft)).toBe(false);
        expect(await isFactUneditedCompanionDraft(denied, draft)).toBe(false);
        expect(await isFactUneditedCompanionDraft(allowed, draft)).toBe(true);
        expect((await listReadableFactRefs(denied, ['note.entry'])).map(ref => ref.id)).toEqual([other]);
        expect(await listReadableFactRefs(teaching, ['note.entry'])).toEqual([]);
        expect(await listReadableFactRefs(storage, ['note.entry'], 512, { patternIds: [] })).toEqual([]);
        for (const limit of [0, 1025]) {
          await expect(listReadableFactRefs(storage, ['note.entry'], limit))
            .rejects.toBeInstanceOf(InvalidReadRequestError);
        }
      });
      await db.query('UPDATE facts SET retracted_rev=current_rev WHERE learner_id=$1 AND id=$2', [learner, draft]);
      await db.snapshot({ learner }, async tx => {
        const storage = createCommandReadContext(tx, 'storage');
        expect(await isFactUneditedCompanionDraft(storage, draft)).toBe(false);
      });
      await db.query("INSERT INTO tombstones(learner_id,kind,id,generation) VALUES($1,'fact',$2,1)", [learner, other]);
      await db.snapshot({ learner }, async tx => {
        expect(await listReadableFactRefs(createCommandReadContext(tx, 'storage'), ['note.entry'])).toEqual([]);
      });
    });
    it('rolls back the fact, registration, receipt and tick together', async () => {
      await db.query('CREATE TABLE handoff(tick bigint)');
      const fail = createCommandHandler(db, { modules: [noteModule()], hooks: { onFactsChanged: async (tx, tick) => {
        await tx.query('INSERT INTO handoff VALUES($1)', [tick]);
        throw new Error('handoff failure');
      } } });
      await expect(fail(request)).rejects.toThrow('handoff failure');
      for (const table of ['facts', 'fact_revs', 'commands', 'handoff']) {
        expect((await db.query(`SELECT * FROM ${table}`)).rows, table).toEqual([]);
      }
      expect(await clock()).toEqual([{ clock: '0' }]);
    });
    it('rejects lossy JSON identities and cross-learner inserts', async () => {
      for (const input of [NaN, { a: undefined }, new Date(), [, 1]]) {
        expect(() => canonicalJsonString(input)).toThrow();
      }
      expect(canonicalJsonString({ b: 2, a: 1 })).toBe(canonicalJsonString({ a: 1, b: 2 }));
      await expect(db.tx({ learner }, tx => tx.insert('facts', { learner_id: 'other' }))).rejects.toThrow('scope');
    });
  });
}

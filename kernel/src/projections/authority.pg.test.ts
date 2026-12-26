import { aroundEach, describe, expect, it, vi } from 'vitest';
import { eligible, publisher, teaching } from '../../test/authorized-read.ts';
import { createCommandHandler } from '../commands/handle.ts';
import { createBusScope } from '../bus.ts';
import { createPropagationHooks } from '../derivations/propagation.ts';
import { revalidateManifestBatch } from '../derivations/batch-revalidate.ts';
import { revalidateManifest } from '../derivations/revalidate.ts';
import { commandId, derivationId, factId, learnerId, type FactId, type Revision } from '../declarations/ids.ts';
import type { Manifest, ManifestInput } from '../derivations/manifest.ts';
import { applyEvidence, eraseFact, factWriter } from '../../test/fact-writer.ts';
import { noteAccessModule, noteModule } from '../../test/commands/fixture.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../test/learner-database.ts';
import { acknowledgeStartedWork, type WorkRef } from '../work/index.ts';
import { runEffect } from '../work/effects.ts';
import { LifecycleError } from '../lifecycle.ts';
import { newUlid } from '../work/identity.ts';
import type { Db, DbTransaction, SqlValue, Tick } from '../db/types.ts';
import { assertManifestAuth, proveAuthDisjoint, verifyManifestAuth } from './barrier.ts';
import { authCleanupSlot, executeAuthCleanup, runAuthCleanupBatch } from './p3.ts';

const learner = learnerId(newUlid()), hooks = createPropagationHooks([]);
const source = factId(newUlid()), other = factId(newUlid()), erased = factId(newUlid());
const factInput = (id: FactId, rev = 1, accessEpoch = '0', mode: 'following' | 'pinned' = 'following'): ManifestInput =>
  ({ kind: 'fact', id, rev: rev as Revision, accessEpoch: accessEpoch as Tick, mode });
const rangeInput = (slotType: string, watermark: Tick, members: readonly [string, string][]): ManifestInput => ({
  kind: 'range', slotType, scope: { kp: 'K' }, watermark,
  members: members.map(([slotKey, id]) => ({ slotKey, derivationId: derivationId(id) })),
});
const manifest = (purpose: string, gatherTick: string, inputs: readonly ManifestInput[]): Manifest =>
  ({ version: 1, learner, purpose, gatherTick: gatherTick as Tick, inputs: [...inputs] });

describe.skipIf(!testDatabaseUrl)('projection authority', () => {
  let db: Db;
  aroundEach(run => withLearnerDatabase(learner, async database => {
    db = database;
    await run();
  }));
  const writer: ReturnType<typeof factWriter> = (writes, n) =>
    factWriter(db, { learner, purpose: 'storage' })(writes, n);
  const snapshot = <T>(run: Parameters<typeof db.snapshot<T>>[1]) => db.snapshot({ learner }, run);
  const rows = async <T = Record<string, unknown>>(sql: string, params: readonly SqlValue[] = []) =>
    (await db.query<T>(sql, [learner, ...params])).rows;
  const writeTx = (run: (tx: DbTransaction, tick: Tick, publish: ReturnType<typeof publisher>) => unknown) =>
    db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      await run(tx, tick, publisher(tx, tick));
      return tick;
    }));
  const seedNotes = (entries: [FactId, string, string[]?][], command = 1) =>
    writer(entries.map(([id, text, purpose = teaching]) =>
      ({ kind: 'create', id, factType: 'note.entry', data: { text }, purpose })), command);
  const startCleanup = async (requested_tick: string) => {
    const work = await rows<{ id: string; generation: string; execution_ref: string }>(
      `SELECT id, generation::text, requested_tick::text, state, execution_ref FROM work
       WHERE learner_id=$1 AND slot_type=$2 AND slot_key='v1'`, [authCleanupSlot]);
    expect(work).toMatchObject([{ requested_tick, state: 'ready' }]);
    const { id: workId, generation, execution_ref: executionRef } = work[0]!;
    expect(await rows(`SELECT state, generation::text FROM work_outbox
      WHERE learner_id=$1 AND work_id=$2 ORDER BY generation DESC LIMIT 1`, [workId]))
      .toEqual([{ state: 'routed_pending', generation }]);
    expect(await acknowledgeStartedWork(db, executionRef, { deriver: authCleanupSlot })).toMatchObject({ workId });
    return { learner, workId, generation, executionRef } satisfies WorkRef & { executionRef: string };
  };
  const mutate = (writes: Parameters<typeof applyEvidence>[2], notify = true) =>
    writeTx(async (tx, tick) => {
      const changes = await applyEvidence(tx, tick, writes);
      if (notify) await hooks.onFactsChanged(tx, tick, changes);
    });
  const revokePurpose = (id: FactId, notify = true) =>
    mutate([{ kind: 'set_purpose', id, expectedRev: 1 as Revision, purpose: ['storage'] }], notify);
  const regrant = (id: FactId) =>
    writer([{ kind: 'set_purpose', id, expectedRev: 2 as Revision, purpose: teaching }], 2);
  const requestErasure = (root_id: FactId) => writeTx((tx, generation) => tx.insert('erasure_requests', {
    learner_id: learner, request_id: commandId(newUlid()), root_id, expected_rev: 1, generation,
  }));

  it('maintains dependencies, scope intervals and projection watermarks, then resumes cleanup', async () => {
    await seedNotes([[source, 'A'], [other, 'B']]);
    const gradeA = newUlid(), gradeB = newUlid(), range = newUlid(), summary = newUlid();
    const grades: [string, string][] = [['a', gradeA], ['b', gradeB]];
    await writeTx(async (_, __, publish) => {
      await publish('p3.grade', 'a', gradeA, 'A', [factInput(source)], { kp: 'K' });
      await publish('p3.grade', 'b', gradeB, 'B', [factInput(other)], { kp: 'K' });
    });
    const summaryInputs = (tick: Tick) => [factInput(source), rangeInput('p3.grade', tick, grades)];
    const rangeTick = await writeTx(async (tx, tick, publish) => {
      await eligible(tx, 'p3.grade');
      await publish('p3.range', 'k', range, 'R', [rangeInput('p3.grade', tick, grades)]);
      await publish('p3.summary', 's', summary, 'S', summaryInputs(tick));
    });
    const dependencies = await rows(`SELECT * FROM dependency
      WHERE learner_id=$1 AND output_key=$2 AND output_version='effective'`, [summary]);
    for (const role of ['access', 'evidence']) {
      expect(dependencies).toContainEqual(expect.objectContaining({
        input_kind: 'fact', input_key: source, input_version: '1', role,
      }));
    }
    expect(dependencies).toEqual(expect.arrayContaining([
      expect.objectContaining({ input_kind: 'range', input_key: 'p3.grade', member_ordinal: 0 }),
      expect.objectContaining({ input_kind: 'slot', input_key: '["p3.grade", "a"]', input_version: gradeA,
        member_ordinal: 1, scope_id: expect.any(String), watermark: rangeTick, role: 'access' }),
      expect.objectContaining({ input_kind: 'slot', input_key: '["p3.grade", "b"]', input_version: gradeB,
        member_ordinal: 2, role: 'evidence' }),
    ]));
    const members = () => rows(`SELECT slot_key, valid_from_tick::text, valid_to_tick::text, current_id, scope_version
      FROM scope_member WHERE learner_id=$1 ORDER BY slot_key, valid_from_tick`);
    const initial = grades.map(([slot_key, current_id]) => ({
      slot_key, current_id, valid_from_tick: rangeTick, valid_to_tick: null, scope_version: 1,
    }));
    expect(await members()).toEqual(initial);
    const summaryManifest = manifest('storage', rangeTick, summaryInputs(rangeTick));
    const heads = await rows(`SELECT slot_key, derivation_id, lifecycle, coverage, validated_auth_tick::text
      FROM projection_head WHERE learner_id=$1 AND slot_key IN ('k','s') ORDER BY slot_key`);
    const current = { lifecycle: 'effective', coverage: 'complete', validated_auth_tick: '0' };
    expect(heads).toEqual([
      { ...current, slot_key: 'k', derivation_id: range }, { ...current, slot_key: 's', derivation_id: summary },
    ]);
    const verify = () => snapshot(tx => verifyManifestAuth(tx, [{ manifest: summaryManifest }]));
    expect(await verify()).toMatchObject({ valid: true });
    const revokeTick = await revokePurpose(source);
    expect(await rows('SELECT auth_changed_tick::text FROM learners WHERE id=$1'))
      .toEqual([{ auth_changed_tick: revokeTick }]);
    const states = await rows<{ id: string; lifecycle: string }>(
      'SELECT id, lifecycle FROM derivations WHERE learner_id=$1 AND id=ANY($2::text[])',
      [[gradeA, gradeB, range, summary]]);
    expect(Object.fromEntries(states.map(row => [row.id, row.lifecycle]))).toEqual({
      [gradeA]: 'stale', [gradeB]: 'effective', [range]: 'stale', [summary]: 'stale',
    });
    expect(await members()).toEqual([
      { ...initial[0], valid_to_tick: revokeTick },
      { slot_key: 'a', valid_from_tick: revokeTick, valid_to_tick: null, current_id: null, scope_version: 2 },
      initial[1],
    ]);
    expect(await verify()).toMatchObject({ valid: false });
    await expect(snapshot(tx => assertManifestAuth(tx, [{ manifest: summaryManifest }])))
      .rejects.toBeInstanceOf(LifecycleError);
    const disjoint = (id: FactId) => snapshot(tx => proveAuthDisjoint(tx, '0' as Tick, [id]));
    expect(await disjoint(source)).toMatchObject({ disjoint: false, facts: [source] });
    expect(await disjoint(other)).toMatchObject({ disjoint: true });
    const ref = await startCleanup(revokeTick);
    const first = await db.tx({ learner }, tx => runAuthCleanupBatch(tx, ref, 1));
    expect(first).toMatchObject({ processed: 1, done: false });
    const cursor = () => rows(`SELECT spec#>>'{authCleanup,cursorTick}' AS tick,
      spec#>>'{authCleanup,cursorOrdinal}' AS ordinal FROM work WHERE learner_id=$1 AND id=$2`, [ref.workId]);
    const saved = [{ tick: first!.cursorTick, ordinal: first!.cursorOrdinal }];
    expect(await cursor()).toEqual(saved);
    expect(await rows("SELECT validated_auth_tick::text FROM projection_head WHERE learner_id=$1 AND slot_key='b'"))
      .toEqual([{ validated_auth_tick: '0' }]);
    await expect(db.tx({ learner }, async tx => {
      await runAuthCleanupBatch(tx, ref, 1);
      throw new Error('interrupted cleanup');
    })).rejects.toThrow('interrupted cleanup');
    expect(await cursor()).toEqual(saved);
    expect(await executeAuthCleanup(db, ref, 1)).toMatchObject({ done: true });
    expect(await rows('SELECT slot_key, validated_auth_tick::text, lifecycle FROM projection_head WHERE learner_id=$1'))
      .toEqual([{ slot_key: 'b', validated_auth_tick: revokeTick, lifecycle: 'effective' }]);
    expect(await rows('SELECT state FROM work WHERE learner_id=$1 AND id=$2', [ref.workId]))
      .toEqual([{ state: 'satisfied' }]);
    await expect(regrant(source)).resolves.toBeDefined();
    expect(await rows('SELECT lifecycle FROM derivations WHERE learner_id=$1 AND id=$2', [gradeA]))
      .toEqual([{ lifecycle: 'stale' }]);
    expect(await rows('SELECT state, generation::text FROM work WHERE learner_id=$1 AND id=$2', [ref.workId]))
      .toEqual([{ state: 'ready', generation: '2' }]);
  });

  it('batch revalidation matches single checks across scoped purpose, pinned, asof and moving ranges', async () => {
    const fact = factId(newUlid()), member = factId(newUlid());
    await seedNotes([[fact, 'scoped', [...teaching, 'background-research']], [member, 'member']]);
    const handler = createCommandHandler(db, {
      modules: [noteAccessModule()], hooks: { onFactsChanged: async () => {} },
    });
    await handler({ learner, actor: 'learner', purpose: 'storage', type: 'note.purpose', id: commandId(newUlid()),
      input: { id: fact, rev: 1, purpose: teaching, scoped: 'background-research' } });
    const oldMember = newUlid(), current = newUlid();
    const range = (tick: Tick) => rangeInput('p3.member', tick, [['m', current]]);
    const at = await writeTx(async (tx, tick, publish) => {
      await publish('p3.member', 'm', oldMember, 'old', [factInput(member)], { kp: 'K' });
      await publish('p3.member', 'm', current, 'new', [factInput(member)], { kp: 'K' }, { previous: oldMember });
      await eligible(tx, 'p3.member');
      await publish('p3.range', 'r', newUlid(), 'R', [range(tick)]);
    });
    const oldSlot = (mode: 'following' | 'asof'): ManifestInput => ({
      kind: 'slot', slotType: 'p3.member', slotKey: 'm', derivationId: derivationId(oldMember), mode,
    });
    const cases = [
      ['current', factInput(fact)], ['invalid', factInput(fact), 'background-research'],
      ['invalid', factInput(fact, 1, '0', 'pinned')], ['current', factInput(fact, 1, '1', 'pinned')],
      ['invalid', oldSlot('following')], ['behind', oldSlot('asof')], ['current', range(at)],
    ] as const;
    const tests = cases.map(([, input, purpose = 'storage']) => ({ manifest: manifest(purpose, at, [input]) }));
    const batch = await snapshot(tx => revalidateManifestBatch(tx, tests));
    expect(batch).toHaveLength(tests.length);
    for (const [i, test] of tests.entries()) {
      const result = batch[i]!;
      expect(result).toEqual(await snapshot(tx => revalidateManifest(tx, test.manifest)));
      expect(result.kind === 'valid' ? result.freshness : 'invalid', JSON.stringify(test)).toBe(cases[i]![0]);
    }
  });

  it('tracks high-fanout submission and batched reverse-dependency cleanup progress', async () => {
    const sources = [factId(newUlid()), factId(newUlid()), factId(newUlid())];
    await seedNotes(sources.map((id, index) => [id, String(index)]));
    const derivations: string[] = [];
    const tickValue = await writeTx(async (_, __, publish) => {
      for (const source of sources) {
        for (let i = 0; i < 24; i++) {
          const id = newUlid();
          derivations.push(id);
          await publish('p3.hot', `${source}-${i}`, id, 'H', [factInput(source)]);
        }
      }
    });
    const revokeTick = await mutate(sources.map(id => ({
      kind: 'set_purpose' as const, id, expectedRev: 1 as Revision, purpose: ['storage'],
    })));
    expect(await rows(`SELECT count(*)::int AS n FROM derivations WHERE learner_id=$1 AND id=ANY($2::text[])
      AND lifecycle='stale' AND invalidated_tick=$3::bigint`, [derivations, revokeTick])).toEqual([{ n: 72 }]);
    const ref = await startCleanup(revokeTick);
    const next = () => db.tx({ learner }, tx => runAuthCleanupBatch(tx, ref, 2));
    await expect(next()).resolves.toMatchObject({ processed: 2, affected: 48, done: false });
    await expect(next()).resolves.toMatchObject({ processed: 1, affected: 24, done: true });
    expect(await rows('SELECT count(*)::int AS n FROM projection_head WHERE learner_id=$1')).toEqual([{ n: 0 }]);
    expect(BigInt(revokeTick)).toBe(BigInt(tickValue) + 1n);
  });

  it('fences effect dispatch, old handles and erasure cleanup after revocation or grant epoch changes', async () => {
    await seedNotes([[source, 'live']]);
    const derived = newUlid();
    const inputs = [factInput(source)];
    const tick = await writeTx((_, __, publish) =>
      publish('p3.effect', 'e', derived, 'E', inputs, {}, { purpose: 'teaching' }));
    expect(tick).toBe('2');
    const effectManifest = manifest('teaching', tick, inputs);
    const invoke = vi.fn(async (_id: string, check: (tx: DbTransaction) => Promise<void>) =>
      ({ ok: await db.tx({ learner }, check).then(() => true) }));
    const request = {
      learner, ownerKind: 'session' as const, ownerId: newUlid(),
      stepKey: 'send', label: 'test-send', input: { text: 'out' },
    };
    const actor = {
      actor: 'learner' as const, purpose: 'teaching', maySend: () => true, defaultPreset: 'ref' as const,
      presets: new Map([['ref', (fact: { ref: unknown }) => fact.ref]]),
    };
    const handler = createCommandHandler(db, { modules: [noteModule()], hooks: { onFactsChanged: async () => {} } });
    const bus = createBusScope({ learner, db }, actor, handler);
    const opened = await bus.resolve([{ id: source, mode: 'following' }], 'ref', { materializeThresholdBytes: 1 });
    const handles = Object.keys(opened.handles ?? {});
    expect(handles).toHaveLength(1);
    const handleId = handles[0] as `@res_${string}`;
    expect(await bus.openHandle!(handleId)).toBeDefined();
    const gate = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
    const inFlight = runEffect(db, { ...request, ownerId: newUlid() }, async (id, checkDispatch) => {
      reached.resolve();
      await gate.promise;
      return invoke(id, checkDispatch);
    }, undefined, { manifest: effectManifest });
    await reached.promise;
    const revoked = await revokePurpose(source);
    gate.resolve();
    await expect(inFlight).rejects.toMatchObject({ code: 'auth_barrier_stale' });
    expect(invoke).toHaveBeenCalledTimes(1);
    await expect(runEffect(db, request, invoke, undefined, { manifest: effectManifest }))
      .rejects.toMatchObject({ code: 'auth_barrier_stale' });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(await bus.openHandle!(handleId)).toBeUndefined();
    expect(await rows('SELECT lifecycle FROM derivations WHERE learner_id=$1 AND id=$2', [derived]))
      .toEqual([{ lifecycle: 'stale' }]);
    expect(BigInt(revoked)).toBeGreaterThan(BigInt(tick));
    await regrant(source);
    expect(await bus.openHandle!(handleId)).toBeUndefined();
    const selection = factId(newUlid());
    const recipients = [{ id: learner, purpose: 'teaching' }];
    const continuity = teaching.map(purpose => ({ id: learner, purpose, sinceEpoch: '1' }));
    await writeTx(async (tx, tick) => {
      await applyEvidence(tx, tick, [{
        kind: 'create', id: selection, factType: 'capture.externalSelection', purpose: ['storage'],
        data: { id: selection, root: { kind: 'page', id: 'p' }, preset: 'learning', active: true,
          recipients, continuity },
      }]);
      const work = await tx.query('SELECT requested_tick::text FROM work WHERE learner_id=$1 AND slot_type=$2',
        [learner, authCleanupSlot]);
      expect(work.rows).toEqual([{ requested_tick: tick }]);
    });
    await seedNotes([[erased, 'erase']], 3);
    await requestErasure(erased);
    for (const table of ['scope_member', 'projection_head']) {
      expect(await rows(`SELECT count(*)::int AS n FROM ${table} WHERE learner_id=$1`)).toEqual([{ n: 0 }]);
    }
    expect(await rows('SELECT 1 FROM dependency WHERE learner_id=$1 AND (output_key=$2 OR input_key=$2)', [erased]))
      .toEqual([]);
    expect(await rows('SELECT 1 FROM dependency WHERE learner_id=$1 AND input_key=$2', [source])).not.toEqual([]);
  });

  it('keeps behind watermarks and treats erase and memory holds as auth overlapping', async () => {
    const hold = factId(newUlid()), derived = newUlid();
    await seedNotes([[source, 'A'], [erased, 'E', ['storage']]]);
    await writeTx((_, __, publish) => publish('p3.behind', 'h', derived, 'V', [factInput(source)]));
    const head = () => rows(`SELECT lifecycle, freshness, validated_auth_tick::text FROM projection_head
      WHERE learner_id=$1 AND derivation_id=$2`, [derived]);
    expect(await head()).toEqual([{ lifecycle: 'effective', freshness: 'current', validated_auth_tick: '0' }]);
    const since = await writeTx(tx => tx.query(
      "UPDATE derivations SET freshness='behind' WHERE learner_id=$1 AND id=$2", [learner, derived]));
    expect(await head()).toEqual([{ lifecycle: 'effective', freshness: 'behind', validated_auth_tick: '0' }]);
    expect(await rows('SELECT clock::text FROM learners WHERE id=$1')).toEqual([{ clock: since }]);
    await writer([{ kind: 'create', id: hold, factType: 'companion.memoryHold', data: { target: source, held: true },
      purpose: ['storage'] }], 2);
    const disjoint = (id: FactId) => snapshot(tx => proveAuthDisjoint(tx, since, [id]));
    expect(await disjoint(source)).toMatchObject({ disjoint: false, facts: [source] });
    expect(await disjoint(erased)).toMatchObject({ disjoint: true });
    await requestErasure(erased);
    expect(await disjoint(erased)).toMatchObject({ disjoint: false });
    expect(await snapshot(tx => proveAuthDisjoint(tx, '0' as Tick, [source]))).toMatchObject({ disjoint: false });
  });

  it('cleans nested dependency closure and indexes members added after an empty range', async () => {
    await seedNotes([[source, 'A'], [other, 'B']]);
    const one = newUlid(), two = newUlid(), three = newUlid(), unrelated = newUlid();
    await writeTx(async (_, __, publish) => {
      const slot = (slotKey: string, id: string): ManifestInput => ({
        kind: 'slot', slotType: 'p3.chain', slotKey, derivationId: derivationId(id), mode: 'following',
      });
      await publish('p3.chain', 'one', one, '1', [factInput(source)]);
      await publish('p3.chain', 'two', two, '2', [slot('one', one)]);
      await publish('p3.chain', 'three', three, '3', [slot('two', two)]);
      await publish('p3.other', 'u', unrelated, 'U', [factInput(other)]);
    });
    const revokeTick = await revokePurpose(source, false);
    const ref = await startCleanup(revokeTick);
    expect(await executeAuthCleanup(db, ref, 2)).toMatchObject({ done: true });
    const ticks = async () => Object.fromEntries((await rows<{ derivation_id: string; validated_auth_tick: string }>(
      'SELECT derivation_id, validated_auth_tick::text FROM projection_head WHERE learner_id=$1'))
      .map(row => [row.derivation_id, row.validated_auth_tick]));
    expect(await ticks()).toEqual({ [one]: '0', [two]: '0', [three]: '0', [unrelated]: revokeTick });
    const grade = newUlid(), range = newUlid();
    await writeTx(async (tx, tick, publish) => {
      await publish('p3.late', 'k', range, 'R', [rangeInput('p3.late', tick, [])], { kp: 'K' });
      await publish('p3.late', 'z', grade, 'Z', [factInput(source)], { kp: 'K' });
      await tx.query(`UPDATE slot_state SET evidence_eligible=true
        WHERE learner_id=$1 AND slot_type='p3.late' AND slot_key='z'`, [learner]);
    });
    expect(await rows(`SELECT slot_key FROM scope_member
      WHERE learner_id=$1 AND slot_type='p3.late' AND slot_key='z' AND valid_to_tick IS NULL`))
      .toEqual([{ slot_key: 'z' }]);
  });

  it('rebuilds after erasure without resurrecting dependencies or scope members', async () => {
    await seedNotes([[source, 'S'], [erased, 'E']]);
    const grade = newUlid(), range = newUlid();
    await writeTx(async (tx, tick, publish) => {
      await publish('p3.eraseGrade', erased, grade, 'E', [factInput(erased)], { kp: 'K' });
      await eligible(tx, 'p3.eraseGrade');
      await publish('p3.eraseRange', 'r', range, 'R', [rangeInput('p3.eraseGrade', tick, [[erased, grade]])]);
    });
    const residue = async () => JSON.stringify(await Promise.all(['dependency', 'scope_member'].map(table =>
      rows('SELECT * FROM ' + table + ' WHERE learner_id=$1'))));
    expect(await residue()).toContain(erased);
    await eraseFact(db, { learner }, erased);
    expect(await rows('SELECT id FROM tombstones WHERE learner_id=$1 AND kind=$2', ['fact'])).toEqual([{ id: erased }]);
    expect(await residue()).not.toContain(erased);
    expect(await rows(`SELECT rebuild_shadow(learner_id,id,generation) AS ok FROM work
      WHERE learner_id=$1 AND slot_type='kernel.projectionShadow' AND state='ready'`)).toEqual([{ ok: true }]);
    expect(await residue()).not.toContain(erased);
  });

  it('indexes fact source dependencies before retrieval refresh in one multi-write command', async () => {
    const dependent = factId(newUlid());
    const data = (title: string, rev = 1, epoch = '0') => ({ kind: 'concept', title, aliases: [], blocks: [],
      basis: [{ id: source, rev, epoch }] });
    await writer([
      { kind: 'create', id: source, factType: 'activity.textMaterial', purpose: ['storage'],
        data: { title: '材料', text: 'X' } },
      { kind: 'create', id: dependent, factType: 'content.asset', data: data('甲'), purpose: teaching },
    ], 1);
    await mutate([
      { kind: 'correct', id: dependent, expectedRev: 1 as Revision, data: data('乙', 2, '1') },
      { kind: 'set_purpose', id: source, expectedRev: 1 as Revision, purpose: teaching },
    ], false);
    expect(await rows(`SELECT fact_id, fact_type, rev, source_ids FROM retrieval_index
      WHERE learner_id=$1 AND fact_id=$2`, [dependent]))
      .toEqual([{ fact_id: dependent, fact_type: 'content.asset', rev: 2, source_ids: [source] }]);
  });

  it('deletes same-tick scope members that stop matching through slot and range triggers', async () => {
    const scopeId = (await db.query<{ id: string }>(
      `SELECT kernel_scope_id('p3.tick','storage','{"kp":"K"}'::jsonb) AS id`)).rows[0]!.id;
    await writeTx(async (tx, tick) => {
      await tx.insert('slot_state', { learner_id: learner, slot_type: 'p3.tick', slot_key: 'z', changed_tick: tick,
        scope_keys: JSON.stringify({ kp: 'K' }), evidence_eligible: false });
      const open = () => tx.insert('scope_member', { learner_id: learner, build_id: 1, extractor_version: 2,
        changed_tick: tick, scope_id: scopeId, slot_type: 'p3.tick', slot_key: 'z', valid_from_tick: tick,
        valid_to_tick: null, eligible: true, current_id: null, eligibility_tick: tick, member_changed_tick: tick,
        scope_version: 1 });
      for (const [source, sql] of [
        ['range', `SELECT sync_range_scope_members($1,'p3.tick','storage','{"kp":"K"}'::jsonb,$2)`],
        ['slot', "UPDATE slot_state SET changed_tick=changed_tick WHERE learner_id=$1 AND slot_type='p3.tick'"],
      ] as const) {
        await open();
        await tx.query(sql, source === 'range' ? [learner, tick] : [learner]);
        const after = await tx.query("SELECT 1 FROM scope_member WHERE learner_id=$1 AND slot_key='z'", [learner]);
        expect(after.rowCount, source).toBe(0);
      }
    });
  });

  it('moves a normally invalidated candidate head from candidate/pending to stale/gap', async () => {
    const candidate = newUlid();
    await seedNotes([[source, 'A']]);
    await writeTx((tx, tick) => tx.insert('derivations', {
      learner_id: learner, id: candidate, slot_type: 'p3.candidate', slot_key: 'c',
      deriver: 'test/v1', scope_keys: '{}', value: null, lifecycle: 'candidate', freshness: 'current',
      gather_tick: tick, effective_tick: null, manifest: JSON.stringify(manifest('storage', tick, [factInput(source)])),
      is_shadow: false }));
    const head = () => rows('SELECT lifecycle, coverage FROM projection_head WHERE learner_id=$1 AND derivation_id=$2',
      [candidate]);
    expect(await head()).toEqual([{ lifecycle: 'candidate', coverage: 'pending' }]);
    await mutate([{ kind: 'correct', id: source, expectedRev: 1 as Revision, data: { text: 'B' } }]);
    expect(await head()).toEqual([{ lifecycle: 'stale', coverage: 'gap' }]);
  });
});

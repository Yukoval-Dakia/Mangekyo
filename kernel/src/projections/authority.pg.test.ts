import { aroundEach, describe, expect, it } from 'vitest'; import { applyFactWrites } from '../commands/writes.ts';
import { createCommandHandler } from '../commands/handle.ts'; import { createBusScope } from '../bus.ts';
import { createPropagationHooks } from '../derivations/propagation.ts';
import { revalidateManifestBatch } from '../derivations/batch-revalidate.ts';
import { revalidateManifest } from '../derivations/revalidate.ts';
import { storeSettledValue } from '../derivations/settled-value.ts';
import { defineCommand } from '../declarations/index.ts'; import type { LoadedModule } from '../loader.ts';
import { commandId, derivationId, factId, learnerId, type FactId, type Revision, type Tick } from '../declarations/ids.ts';
import type { Manifest, ManifestInput } from '../derivations/manifest.ts';
import { factWriter } from '../../test/fact-writer.ts'; import { noteModule } from '../../test/commands/fixture.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../test/learner-database.ts';
import { acknowledgeStartedWork, type WorkRef } from '../work/index.ts';
import { runEffect } from '../work/effects.ts'; import { eraseOriginal, LifecycleError } from '../lifecycle.ts';
import { newUlid } from '../work/identity.ts'; import type { Db, DbTransaction, SqlValue } from '../db/types.ts';
import { assertManifestAuth, proveAuthDisjoint, verifyManifestAuth } from './barrier.ts';
import { authCleanupSlot, executeAuthCleanup, runAuthCleanupBatch } from './p3.ts';

const learner = learnerId(newUlid()), hooks = createPropagationHooks([]);
const write = (db: Db) => factWriter(db, { learner, purpose: 'storage' });
const factInput = (id: FactId, rev = 1, accessEpoch = '0', mode: 'following' | 'pinned' = 'following'): ManifestInput =>
  ({ kind: 'fact', id, rev: rev as Revision, accessEpoch: accessEpoch as Tick, mode });
const rangeInput = (slotType: string, watermark: string,
  members: readonly { slotKey: string; derivationId: string }[]): ManifestInput => ({ kind: 'range', slotType, scope: { kp: 'K' },
  watermark: watermark as Tick,
  members: members.map(member => ({ slotKey: member.slotKey, derivationId: derivationId(member.derivationId) })) });
const manifest = (purpose: string, gatherTick: string, inputs: readonly ManifestInput[]): Manifest =>
  ({ version: 1, learner, purpose, gatherTick: gatherTick as Tick, inputs: [...inputs] });
const settle = (tx: DbTransaction, tick: Tick,
  slotType: string, key: string, id: string, scope: Record<string, string>, value: string, source: Manifest, previous?: string) =>
  storeSettledValue(tx, tick, {
    kind: 'publish', slotType, key, id: derivationId(id), deriver: 'test/v1', scope, manifest: source,
    value: { kind: 'value', value }, previous: previous ? derivationId(previous) : null,
  }, hooks);

const scopedCommand = defineCommand({ type: 'note.scope', destructive: true,
  schema: { parse(input: unknown) {
    const value = input as { id: string; rev: number; purpose: string[]; scoped?: string };
    if (!value || typeof value.id !== 'string' || !Number.isInteger(value.rev) || !Array.isArray(value.purpose))
      throw new Error('Invalid scoped purpose input');
    return value;
  } },
  write: (_ctx, input) => [{ kind: 'set_purpose', id: factId(input.id), expectedRev: input.rev as Revision,
    purpose: input.purpose, ...(input.scoped ? { scopedPurpose: input.scoped } : {}) }],
});

describe.skipIf(!testDatabaseUrl)('projection authority', () => {
  let db: Db; let writer: ReturnType<typeof write>;
  aroundEach(run => withLearnerDatabase(learner, async database => {
    db = database; writer = write(db); await run();
  }));
  const snapshot = <T>(run: Parameters<typeof db.snapshot<T>>[1]) => db.snapshot({ learner }, run);
  const q = <T = Record<string, unknown>>(sql: string, params: readonly SqlValue[] = []) =>
    db.query<T>(sql, [learner, ...params]);
  const rows = async <T = Record<string, unknown>>(sql: string, params: readonly SqlValue[] = []) =>
    (await q<T>(sql, params)).rows;
  const writeTx = (run: (tx: DbTransaction, tick: Tick) => unknown) =>
    db.tx({ learner }, tx => tx.withLearnerWrite(async tick => { await run(tx, tick); }));
  const seedNotes = (entries: readonly [FactId, string][], purpose = ['storage', 'teaching']) => writer(entries.map(([id, text]) => ({
    kind: 'create' as const, id, factType: 'note.entry', data: { text }, purpose,
  })), 1);
  const workRef = (work: { id: string; generation: string; execution_ref: string }):
    WorkRef & { executionRef: string } =>
    ({ learner, workId: work.id, generation: work.generation, executionRef: work.execution_ref });
  const workFor = async (slotType: string) => rows<{ id: string; generation: string; execution_ref: string }>(
    'SELECT id, generation::text, execution_ref FROM work WHERE learner_id=$1 AND slot_type=$2', [slotType]);
  const applyWrites = async (writes: Parameters<typeof applyFactWrites>[2], notify = true) => {
    let changed = '';
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      changed = tick;
      const changes = await applyFactWrites(tx, tick, writes,
        { actor: 'learner', purpose: 'storage', commandId: commandId(newUlid()) },
        type => ({ type, schema: { parse: (value: unknown) => value } }));
      if (notify) await hooks.onFactsChanged(tx, tick, changes);
    }));
    return changed;
  };
  const mutate = (writes: Parameters<typeof applyFactWrites>[2]) => applyWrites(writes);
  const revokePurpose = (id: FactId, purpose = ['storage'], expectedRev = 1, notify = true) =>
    applyWrites([{ kind: 'set_purpose', id, expectedRev: expectedRev as Revision, purpose }], notify);

  it('maintains dependencies, scope intervals and projection watermarks, then resumes cleanup', async () => {
    const source = factId(newUlid()), other = factId(newUlid()); await seedNotes([[source, 'A'], [other, 'B']]);
    const gradeA = newUlid(), gradeB = newUlid(), range = newUlid(), summary = newUlid(); let rangeTick = '';
    await writeTx(async (tx, tick) => {
      await settle(tx, tick, 'p3.grade', 'a', gradeA, { kp: 'K' }, 'A', manifest('storage', tick, [factInput(source)]));
      await settle(tx, tick, 'p3.grade', 'b', gradeB, { kp: 'K' }, 'B', manifest('storage', tick, [factInput(other)]));
    });
    await writeTx(async (tx, tick) => {
      await tx.query("UPDATE slot_state SET evidence_eligible=true WHERE learner_id=$1 AND slot_type='p3.grade'", [learner]);
      rangeTick = tick;
      const rangeManifest = manifest('storage', tick, [rangeInput('p3.grade', tick, [
        { slotKey: 'a', derivationId: gradeA }, { slotKey: 'b', derivationId: gradeB },
      ])]); await settle(tx, tick, 'p3.range', 'k', range, {}, 'R', rangeManifest);
      await settle(tx, tick, 'p3.summary', 's', summary, {}, 'S',
        manifest('storage', tick, [factInput(source), ...rangeManifest.inputs]));
    });
    const dependencies = await q(`SELECT output_key, output_version, input_kind, input_key, input_version, role, member_ordinal,
      scope_id, watermark::text FROM dependency WHERE learner_id=$1 AND output_key=$2 ORDER BY input_ordinal, member_ordinal, role`, [summary]);
    expect(dependencies.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ output_version: 'effective', input_kind: 'fact', input_key: source, input_version: '1', role: 'access' }),
      expect.objectContaining({ output_version: 'effective', input_kind: 'fact', input_key: source, input_version: '1', role: 'evidence' }),
      expect.objectContaining({ output_version: 'effective', input_kind: 'range', input_key: 'p3.grade', member_ordinal: 0 }),
      expect.objectContaining({ output_version: 'effective', input_kind: 'slot', input_key: '["p3.grade", "a"]',
        input_version: gradeA, member_ordinal: 1, scope_id: expect.any(String), watermark: rangeTick, role: 'access' }),
      expect.objectContaining({ output_version: 'effective', input_kind: 'slot', input_key: '["p3.grade", "b"]',
        input_version: gradeB, member_ordinal: 2, role: 'evidence' }),
    ]));
    const members = () => rows(`SELECT slot_key, valid_from_tick::text, valid_to_tick::text, current_id, scope_version
      FROM scope_member WHERE learner_id=$1 ORDER BY slot_key, valid_from_tick`);
    expect(await members()).toEqual([
      { slot_key: 'a', valid_from_tick: rangeTick, valid_to_tick: null, current_id: gradeA, scope_version: 1 },
      { slot_key: 'b', valid_from_tick: rangeTick, valid_to_tick: null, current_id: gradeB, scope_version: 1 },
    ]);
    const summaryManifest = manifest('storage', rangeTick, [factInput(source), rangeInput('p3.grade', rangeTick, [
      { slotKey: 'a', derivationId: gradeA }, { slotKey: 'b', derivationId: gradeB },
    ])]);
    const heads = () => rows(`SELECT slot_key, derivation_id, lifecycle, coverage, validated_auth_tick::text
      FROM projection_head WHERE learner_id=$1 ORDER BY slot_key`);
    expect(await heads()).toEqual(expect.arrayContaining([
      expect.objectContaining({ slot_key: 'k', derivation_id: range, lifecycle: 'effective', coverage: 'complete', validated_auth_tick: '0' }),
      expect.objectContaining({ slot_key: 's', derivation_id: summary, lifecycle: 'effective', coverage: 'complete', validated_auth_tick: '0' }),
    ]));
    expect(await snapshot(tx => verifyManifestAuth(tx, [{ manifest: summaryManifest }]))).toMatchObject({ valid: true });
    const revokeTick = await revokePurpose(source);
    expect(await rows('SELECT auth_changed_tick::text FROM learners WHERE id=$1')).toEqual([{ auth_changed_tick: revokeTick }]);
    const statuses = new Map((await rows<{ id: string; lifecycle: string }>(
      'SELECT id, lifecycle FROM derivations WHERE learner_id=$1 AND id=ANY($2::text[])',
      [[gradeA, gradeB, range, summary]])).map(row => [row.id, row.lifecycle]));
    expect(statuses).toEqual(new Map<string, string>([
      [gradeA, 'stale'], [gradeB, 'effective'], [range, 'stale'], [summary, 'stale'],
    ]));
    expect(await members()).toEqual([
      { slot_key: 'a', valid_from_tick: rangeTick, valid_to_tick: revokeTick, current_id: gradeA, scope_version: 1 },
      { slot_key: 'a', valid_from_tick: revokeTick, valid_to_tick: null, current_id: null, scope_version: 2 },
      { slot_key: 'b', valid_from_tick: rangeTick, valid_to_tick: null, current_id: gradeB, scope_version: 1 },
    ]);
    expect(await snapshot(tx => verifyManifestAuth(tx, [{ manifest: summaryManifest }]))).toMatchObject({ valid: false });
    await expect(snapshot(tx => assertManifestAuth(tx, [{ manifest: summaryManifest }]))).rejects.toBeInstanceOf(LifecycleError);
    expect(await snapshot(tx => proveAuthDisjoint(tx, '0' as Tick, [source]))).toMatchObject({ disjoint: false, facts: [source] });
    expect(await snapshot(tx => proveAuthDisjoint(tx, '0' as Tick, [other]))).toMatchObject({ disjoint: true });
    const work = await q(`SELECT id, generation::text, requested_tick::text, state, execution_ref, spec FROM work
      WHERE learner_id=$1 AND slot_type=$2 AND slot_key='v1'`, [authCleanupSlot]);
    expect(work.rows[0]).toMatchObject({ requested_tick: revokeTick, state: 'ready' });
    const ref = workRef(work.rows[0] as { id: string; generation: string; execution_ref: string });
    expect(await rows('SELECT state, generation::text FROM work_outbox WHERE learner_id=$1 AND work_id=$2 ORDER BY generation DESC LIMIT 1', [ref.workId]))
      .toEqual([{ state: 'routed_pending', generation: ref.generation }]);
    expect(await acknowledgeStartedWork(db, ref.executionRef, { deriver: authCleanupSlot })).toMatchObject({ workId: ref.workId });
    const first = await db.tx({ learner }, tx => runAuthCleanupBatch(tx, ref, 1));
    expect(first).toMatchObject({ processed: 1, done: false });
    const cursorAfterFirst = first!.cursorTick + ':' + first!.cursorOrdinal;
    expect(await rows("SELECT validated_auth_tick::text FROM projection_head WHERE learner_id=$1 AND slot_key='b'"))
      .toEqual([{ validated_auth_tick: '0' }]);
    await expect(db.tx({ learner }, async tx => {
      await runAuthCleanupBatch(tx, ref, 1); throw new Error('interrupted cleanup');
    })).rejects.toThrow('interrupted cleanup');
    expect(await rows(`SELECT spec#>>'{authCleanup,cursorTick}' AS tick, spec#>>'{authCleanup,cursorOrdinal}' AS ordinal
      FROM work WHERE learner_id=$1 AND id=$2`, [ref.workId]))
      .toEqual([{ tick: first!.cursorTick, ordinal: first!.cursorOrdinal }]);
    expect(cursorAfterFirst).toBe(first!.cursorTick + ':' + first!.cursorOrdinal);
    const done = await executeAuthCleanup(db, ref, 1); expect(done).toMatchObject({ done: true });
    expect(await rows('SELECT slot_key, validated_auth_tick::text, lifecycle FROM projection_head WHERE learner_id=$1 ORDER BY slot_key'))
      .toEqual([{ slot_key: 'b', validated_auth_tick: revokeTick, lifecycle: 'effective' }]);
    expect(await rows('SELECT state FROM work WHERE learner_id=$1 AND id=$2', [ref.workId])).toEqual([{ state: 'satisfied' }]);
    await expect(writer([{ kind: 'set_purpose', id: source, expectedRev: 2 as Revision, purpose: ['storage', 'teaching'] }], 2)).resolves.toBeDefined();
    expect(await rows('SELECT lifecycle FROM derivations WHERE learner_id=$1 AND id=$2', [gradeA])).toEqual([{ lifecycle: 'stale' }]);
    expect(await rows('SELECT state, generation::text FROM work WHERE learner_id=$1 AND id=$2', [ref.workId]))
      .toEqual([{ state: 'ready', generation: '2' }]);
  });

  it('batch revalidation matches single checks across scoped purpose, pinned, asof and moving ranges', async () => {
    const fact = factId(newUlid()), member = factId(newUlid());
    await writer([
      { kind: 'create', id: fact, factType: 'note.entry', data: { text: 'scoped' },
        purpose: ['storage', 'teaching', 'background-research'] },
      { kind: 'create', id: member, factType: 'note.entry', data: { text: 'member' }, purpose: ['storage', 'teaching'] },
    ], 1); const module = noteModule();
    const handler = createCommandHandler(db, {
      modules: [{ ...module, commands: new Map(module.commands).set(scopedCommand.type, scopedCommand) } as LoadedModule],
      hooks: { onFactsChanged: async () => {} },
    });
    await handler({ learner, actor: 'learner', purpose: 'storage', type: 'note.scope', id: commandId(newUlid()),
      input: { id: fact, rev: 1, purpose: ['storage', 'teaching'], scoped: 'background-research' } });
    const oldMember = newUlid(), current = newUlid(), range = newUlid(); let at = '';
    await writeTx(async (tx, tick) => {
      at = tick;
      await tx.query("UPDATE slot_state SET evidence_eligible=true WHERE learner_id=$1 AND slot_type='p3.member'", [learner]);
      await settle(tx, tick, 'p3.member', 'm', oldMember, { kp: 'K' }, 'old', manifest('storage', tick, [factInput(member, 1, '0', 'following')]));
      await settle(tx, tick, 'p3.member', 'm', current, { kp: 'K' }, 'new', manifest('storage', tick, [factInput(member, 1, '0', 'following')]), oldMember);
      await tx.query("UPDATE slot_state SET evidence_eligible=true WHERE learner_id=$1 AND slot_type='p3.member'", [learner]);
      await settle(tx, tick, 'p3.range', 'r', range, {}, 'R', manifest('storage', tick, [rangeInput('p3.member', tick, [
        { slotKey: 'm', derivationId: current },
      ])]));
    });
    const scopedFollowing = manifest('storage', at, [factInput(fact, 1, '0', 'following')]);
    const scopedDenied = manifest('background-research', at, [factInput(fact, 1, '0', 'following')]);
    const pinnedOld = manifest('storage', at, [factInput(fact, 1, '0', 'pinned')]);
    const pinnedCurrent = manifest('storage', at, [factInput(fact, 1, '1', 'pinned')]);
    const oldSlot = (mode: 'following' | 'asof') => manifest('storage', at, [{ kind: 'slot', slotType: 'p3.member',
      slotKey: 'm', derivationId: derivationId(oldMember), mode }]);
    const followingOld = oldSlot('following'), asofOld = oldSlot('asof');
    const movingRange = manifest('storage', at, [rangeInput('p3.member', at, [
      { slotKey: 'm', derivationId: current },
    ])]); const tests = [scopedFollowing, scopedDenied, pinnedOld, pinnedCurrent, followingOld, asofOld, movingRange];
    const batch = await snapshot(tx => revalidateManifestBatch(tx, tests.map(item => ({ manifest: item }))));
    const single = []; for (const item of tests) single.push(await snapshot(tx => revalidateManifest(tx, item)));
    expect(batch).toEqual(single);
    expect(batch.map(verdict => verdict.kind === 'valid' ? verdict.freshness : 'invalid')).toEqual([
      'current', 'invalid', 'invalid', 'current', 'invalid', 'behind', 'current',
    ]);
  });

  it('tracks high-fanout submission and batched reverse-dependency cleanup progress', async () => {
    const sources = [factId(newUlid()), factId(newUlid()), factId(newUlid())];
    await writer(sources.map((id, index) => ({
      kind: 'create' as const, id, factType: 'note.entry', data: { text: String(index) }, purpose: ['storage', 'teaching'],
    })), 1);
    const derivations: string[] = []; let tickValue = '';
    await writeTx(async (tx, tick) => {
      tickValue = tick;
      for (const source of sources) {
        for (let i = 0; i < 24; i++) {
          const id = newUlid(); derivations.push(id);
          await settle(tx, tick, 'p3.hot', `${source}-${i}`, id, {}, 'H', manifest('storage', tick, [factInput(source)]));
        }
      }
    });
    const revokeTick = await mutate(sources.map(id => ({
      kind: 'set_purpose' as const, id, expectedRev: 1 as Revision, purpose: ['storage'],
    })));
    expect(await rows(`SELECT count(*)::int AS n FROM derivations WHERE learner_id=$1 AND id=ANY($2::text[])
      AND lifecycle='stale' AND invalidated_tick=$3::bigint`, [derivations, revokeTick])).toEqual([{ n: 72 }]);
    const ref = workRef((await workFor(authCleanupSlot))[0]!);
    await acknowledgeStartedWork(db, ref.executionRef, { deriver: authCleanupSlot }); const pages = [];
    for (let i = 0; i < 3; i++) {
      const page = await db.tx({ learner }, tx => runAuthCleanupBatch(tx, ref, 2)); if (!page) break;
      pages.push(page); if (page.done) break;
    }
    expect(pages.map(page => [page.processed, page.affected, page.done])).toEqual([[2, 48, false], [1, 24, true]]);
    expect(await rows('SELECT count(*)::int AS n FROM projection_head WHERE learner_id=$1')).toEqual([{ n: 0 }]);
    expect(tickValue).not.toBe('');
  });

  it('fences effect dispatch, old handles and erasure cleanup after revocation or grant epoch changes', async () => {
    const source = factId(newUlid()), derived = newUlid(); await seedNotes([[source, 'live']]);
    await writeTx((tx, tick) => settle(tx, tick, 'p3.effect', 'e', derived, {}, 'E', manifest('teaching', tick, [factInput(source)])));
    const effectManifest = manifest('teaching', '2', [factInput(source)]);
    const invoke = async (_id: string, checkDispatch: (tx: DbTransaction) => Promise<void>) =>
      ({ ok: await db.tx({ learner }, checkDispatch).then(() => true) });
    const request = { learner, ownerKind: 'session' as const, ownerId: newUlid(), stepKey: 'send', label: 'test-send', input: { text: 'out' } };
    const actor = {
      actor: 'learner' as const, purpose: 'teaching', maySend: () => true, defaultPreset: 'ref' as const,
      presets: new Map([['ref', (fact: { ref: unknown }) => fact.ref]]),
    };
    const handler = createCommandHandler(db, { modules: [noteModule()], hooks: { onFactsChanged: async () => {} } });
    const bus = createBusScope({ learner, db }, actor, handler);
    const opened = await bus.resolve([{ id: source, mode: 'following' }], 'ref', { materializeThresholdBytes: 1 });
    const handleId = Object.keys(opened.handles ?? {})[0]! as `@res_${string}`;
    expect(await bus.openHandle!(handleId)).toBeDefined(); let release!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { started = resolve; });
    const inFlight = runEffect(db, { ...request, ownerId: newUlid() }, async (id, checkDispatch) => {
      started(); await gate; await db.tx({ learner }, checkDispatch);
      return { ok: true };
    }, undefined, { manifest: effectManifest });
    await reached; const revoked = await revokePurpose(source);
    release(); await expect(inFlight).rejects.toMatchObject({ code: 'auth_barrier_stale' });
    const calls: string[] = [];
    await expect(runEffect(db, request, async (id, check) => {
      calls.push(id);
      return invoke(id, check);
    }, undefined, { manifest: effectManifest })).rejects.toMatchObject({ code: 'auth_barrier_stale' });
    expect(calls).toEqual([]); expect(await bus.openHandle!(handleId)).toBeUndefined();
    expect(await rows('SELECT lifecycle FROM derivations WHERE learner_id=$1 AND id=$2', [derived])).toEqual([{ lifecycle: 'stale' }]);
    await writer([{ kind: 'set_purpose', id: source, expectedRev: 2 as Revision, purpose: ['storage', 'teaching'] }], 2);
    expect(await bus.openHandle!(handleId)).toBeUndefined(); expect(revoked).not.toBe('');
    const selection = factId(newUlid());
    await writeTx(async (tx, tick) => {
      await applyFactWrites(tx, tick, [{ kind: 'create', id: selection, factType: 'capture.externalSelection', purpose: ['storage'],
        data: { id: selection, root: { kind: 'page', id: 'p' }, preset: 'learning', active: true,
          recipients: [{ id: learner, purpose: 'teaching' }],
          continuity: [{ id: learner, purpose: 'storage', sinceEpoch: '1' }, { id: learner, purpose: 'teaching', sinceEpoch: '1' }] } }],
        { actor: 'learner', purpose: 'storage', commandId: commandId(newUlid()) },
        type => ({ type, schema: { parse: (value: unknown) => value } }));
      expect((await tx.query('SELECT generation::text, requested_tick::text FROM work WHERE learner_id=$1 AND slot_type=$2',
        [learner, authCleanupSlot])).rows[0]).toMatchObject({ requested_tick: String(tick) });
    });
    const erased = factId(newUlid());
    await writer([{ kind: 'create', id: erased, factType: 'note.entry', data: { text: 'erase' }, purpose: ['storage', 'teaching'] }], 3);
    await writeTx((tx, tick) => tx.insert('erasure_requests', {
      learner_id: learner, request_id: commandId(newUlid()), root_id: erased, expected_rev: 1, generation: tick,
    }));
    for (const table of ['scope_member', 'projection_head']) {
      expect(await rows(`SELECT count(*)::int AS n FROM ${table} WHERE learner_id=$1`)).toEqual([{ n: 0 }]);
    }
    expect(await rows(`SELECT count(*)::int AS n FROM dependency WHERE learner_id=$1 AND (output_key=$2 OR input_key=$2)`, [erased]))
      .toEqual([{ n: 0 }]);
    expect((await rows<{ n: number }>('SELECT count(*)::int AS n FROM dependency WHERE learner_id=$1 AND input_key=$2', [source]))[0]!.n)
      .toBeGreaterThan(0);
  });

  it('keeps behind watermarks and treats erase and memory holds as auth overlapping', async () => {
    const source = factId(newUlid()), erased = factId(newUlid()), hold = factId(newUlid());
    await writer([
      { kind: 'create', id: source, factType: 'note.entry', data: { text: 'A' }, purpose: ['storage', 'teaching'] },
      { kind: 'create', id: erased, factType: 'note.entry', data: { text: 'E' }, purpose: ['storage'] },
    ], 1); const derived = newUlid();
    await writeTx((tx, tick) => settle(tx, tick, 'p3.behind', 'h', derived, {}, 'V', manifest('storage', tick, [factInput(source)])));
    const head = () => rows('SELECT lifecycle, freshness, validated_auth_tick::text FROM projection_head WHERE learner_id=$1 AND derivation_id=$2', [derived]);
    expect(await head()).toEqual([{ lifecycle: 'effective', freshness: 'current', validated_auth_tick: '0' }]);
    await writeTx(tx => tx.query("UPDATE derivations SET freshness='behind' WHERE learner_id=$1 AND id=$2", [learner, derived]));
    expect(await head()).toEqual([{ lifecycle: 'effective', freshness: 'behind', validated_auth_tick: '0' }]);
    const since = String((await rows<{ clock: string }>('SELECT clock::text FROM learners WHERE id=$1'))[0]!.clock);
    await writer([{ kind: 'create', id: hold, factType: 'companion.memoryHold', data: { target: source, held: true },
      purpose: ['storage'] }], 2);
    expect(await db.snapshot({ learner }, tx => proveAuthDisjoint(tx, since as Tick, [source]))).toMatchObject({
      disjoint: false, facts: [source],
    });
    expect(await db.snapshot({ learner }, tx => proveAuthDisjoint(tx, since as Tick, [erased]))).toMatchObject({ disjoint: true });
    await writeTx((tx, tick) => tx.insert('erasure_requests', { learner_id: learner, request_id: commandId(newUlid()), root_id: erased,
      expected_rev: 1, generation: tick }));
    expect(await db.snapshot({ learner }, tx => proveAuthDisjoint(tx, '0' as Tick, [source]))).toMatchObject({ disjoint: false });
  });

  it('cleans nested dependency closure and indexes members added after an empty range', async () => {
    const source = factId(newUlid()), other = factId(newUlid()); await seedNotes([[source, 'A'], [other, 'B']]);
    const one = newUlid(), two = newUlid(), three = newUlid(), unrelated = newUlid();
    await writeTx(async (tx, tick) => {
      const slot = (type: string, key: string, id: string): ManifestInput => ({
        kind: 'slot', slotType: type, slotKey: key, derivationId: derivationId(id), mode: 'following',
      });
      await settle(tx, tick, 'p3.chain', 'one', one, {}, '1', manifest('storage', tick, [factInput(source)]));
      await settle(tx, tick, 'p3.chain', 'two', two, {}, '2', manifest('storage', tick, [slot('p3.chain', 'one', one)]));
      await settle(tx, tick, 'p3.chain', 'three', three, {}, '3', manifest('storage', tick, [slot('p3.chain', 'two', two)]));
      await settle(tx, tick, 'p3.other', 'u', unrelated, {}, 'U', manifest('storage', tick, [factInput(other)]));
    });
    const revokeTick = await revokePurpose(source, ['storage'], 1, false);
    const ref = workRef((await workFor(authCleanupSlot))[0]!);
    await acknowledgeStartedWork(db, ref.executionRef, { deriver: authCleanupSlot });
    expect(await executeAuthCleanup(db, ref, 2)).toMatchObject({ done: true });
    const ticks = async () => Object.fromEntries((await rows<{ derivation_id: string; validated_auth_tick: string }>(
      'SELECT derivation_id, validated_auth_tick::text FROM projection_head WHERE learner_id=$1'))
      .map(row => [row.derivation_id, row.validated_auth_tick]));
    expect(await ticks()).toEqual({ [one]: '0', [two]: '0', [three]: '0', [unrelated]: revokeTick });
    const grade = newUlid(), range = newUlid();
    await writeTx(async (tx, tick) => {
      await settle(tx, tick, 'p3.late', 'k', range, { kp: 'K' }, 'R', manifest('storage', tick, [rangeInput('p3.late', tick, [])]));
      await settle(tx, tick, 'p3.late', 'z', grade, { kp: 'K' }, 'Z', manifest('storage', tick, [factInput(source)]));
      await tx.query("UPDATE slot_state SET evidence_eligible=true WHERE learner_id=$1 AND slot_type='p3.late' AND slot_key='z'", [learner]);
    });
    expect(await rows(`SELECT slot_key FROM scope_member
      WHERE learner_id=$1 AND slot_type='p3.late' AND slot_key='z' AND valid_to_tick IS NULL`))
      .toEqual([{ slot_key: 'z' }]);
  });

  it('erases real payloads and rebuilds shadow without resurrecting tombstoned dependency or scope members', async () => {
    const source = factId(newUlid()), erased = factId(newUlid()); await seedNotes([[source, 'S'], [erased, 'E']]);
    const grade = newUlid(), range = newUlid();
    await writeTx(async (tx, tick) => {
      await settle(tx, tick, 'p3.eraseGrade', erased, grade, { kp: 'K' }, 'E', manifest('storage', tick, [factInput(erased)]));
      await tx.query("UPDATE slot_state SET evidence_eligible=true WHERE learner_id=$1 AND slot_type='p3.eraseGrade'", [learner]);
      await settle(tx, tick, 'p3.eraseRange', 'r', range, {}, 'R',
        manifest('storage', tick, [rangeInput('p3.eraseGrade', tick, [{ slotKey: erased, derivationId: grade }])]));
    });
    const residue = async () => JSON.stringify([
      ...(await db.query('SELECT * FROM dependency WHERE learner_id=$1', [learner])).rows,
      ...(await db.query('SELECT * FROM scope_member WHERE learner_id=$1', [learner])).rows,
    ]); expect(await residue()).toContain(erased);
    await eraseOriginal(db, { learner },
      { actor: 'learner', root: erased, expectedRev: 1, requestId: commandId(newUlid()), confirmed: true },
      async () => ({ ids: [erased], commandTypes: [] }), async () => {});
    expect(await rows('SELECT id FROM tombstones WHERE learner_id=$1 AND kind=$2', ['fact'])).toEqual([{ id: erased }]);
    expect(await residue()).not.toContain(erased);
    const work = (await rows<{ id: string; generation: string }>(
      `SELECT id, generation::text FROM work WHERE learner_id=$1 AND slot_type='kernel.projectionShadow'
       AND state='ready' ORDER BY generation DESC LIMIT 1`))[0]!;
    expect((await rows<{ ok: boolean }>('SELECT rebuild_shadow($1,$2,$3) ok', [work.id, work.generation]))[0]!.ok).toBe(true);
    expect(await residue()).not.toContain(erased);
  });

  it('indexes fact source dependencies before retrieval refresh in one multi-write command', async () => {
    const source = factId(newUlid()), dependent = factId(newUlid());
    const data = (title: string, rev = 1, epoch = '0') => ({ kind: 'concept', title, aliases: [], blocks: [],
      basis: [{ id: source, rev, epoch }] });
    await writer([
      { kind: 'create', id: source, factType: 'activity.textMaterial', data: { title: '材料', text: 'X' }, purpose: ['storage'] },
      { kind: 'create', id: dependent, factType: 'content.asset', data: data('甲'), purpose: ['storage', 'teaching'] },
    ], 1);
    await writeTx(async (tx, tick) => {
      await applyFactWrites(tx, tick, [
        { kind: 'correct', id: dependent, expectedRev: 1 as Revision, data: data('乙', 2, '1') },
        { kind: 'set_purpose', id: source, expectedRev: 1 as Revision, purpose: ['storage', 'teaching'] },
      ], { actor: 'learner', purpose: 'storage', commandId: commandId(newUlid()) },
      type => ({ type, schema: { parse: (value: unknown) => value } }));
    });
    expect(await rows('SELECT fact_id, fact_type, rev, source_ids FROM retrieval_index WHERE learner_id=$1 AND fact_id=$2', [dependent]))
      .toEqual([{ fact_id: dependent, fact_type: 'content.asset', rev: 2, source_ids: [source] }]);
  });

  it('deletes same-tick scope members that stop matching through slot and range triggers', async () => {
    const scopeId = (await db.query<{ id: string }>(`SELECT kernel_scope_id('p3.tick','storage','{"kp":"K"}'::jsonb) AS id`)).rows[0]!.id;
    await writeTx(async (tx, tick) => {
      await tx.insert('slot_state', { learner_id: learner, slot_type: 'p3.tick', slot_key: 'z', changed_tick: tick,
        scope_keys: JSON.stringify({ kp: 'K' }), evidence_eligible: false });
      const open = () => tx.insert('scope_member', { learner_id: learner, build_id: 1, extractor_version: 2,
        changed_tick: tick, scope_id: scopeId, slot_type: 'p3.tick', slot_key: 'z', valid_from_tick: tick,
        valid_to_tick: null, eligible: true, current_id: null, eligibility_tick: tick, member_changed_tick: tick,
        scope_version: 1 });
      await open();
      await tx.query(`SELECT sync_range_scope_members($1,'p3.tick','storage','{"kp":"K"}'::jsonb,$2)`, [learner, tick]);
      expect((await tx.query('SELECT 1 FROM scope_member WHERE learner_id=$1 AND slot_key=$2', [learner, 'z'])).rowCount).toBe(0);
      await open();
      await tx.query(`UPDATE slot_state SET changed_tick=changed_tick WHERE learner_id=$1 AND slot_type='p3.tick'`, [learner]);
      expect((await tx.query('SELECT 1 FROM scope_member WHERE learner_id=$1 AND slot_key=$2', [learner, 'z'])).rowCount).toBe(0);
    });
  });

  it('moves a normally invalidated candidate head from candidate/pending to stale/gap', async () => {
    const source = factId(newUlid()), candidate = newUlid(); await seedNotes([[source, 'A']]);
    await writeTx((tx, tick) => tx.insert('derivations', { learner_id: learner, id: candidate, slot_type: 'p3.candidate', slot_key: 'c',
      deriver: 'test/v1', scope_keys: '{}', value: null, lifecycle: 'candidate', freshness: 'current',
      gather_tick: tick, effective_tick: null, manifest: JSON.stringify(manifest('storage', tick, [factInput(source)])),
      is_shadow: false }));
    const head = () => rows('SELECT lifecycle, coverage FROM projection_head WHERE learner_id=$1 AND derivation_id=$2', [candidate]);
    expect(await head()).toEqual([{ lifecycle: 'candidate', coverage: 'pending' }]);
    await mutate([{ kind: 'correct', id: source, expectedRev: 1 as Revision, data: { text: 'B' } }]);
    expect(await head()).toEqual([{ lifecycle: 'stale', coverage: 'gap' }]);
  });
});

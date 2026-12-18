import { expect, it } from 'vitest';
import { applyFactWrites } from '../commands/writes.ts';
import { createCommandHandler } from '../commands/handle.ts';
import { createBusScope } from '../bus.ts';
import { createPropagationHooks } from '../derivations/propagation.ts';
import { revalidateManifestBatch } from '../derivations/batch-revalidate.ts';
import { revalidateManifest } from '../derivations/revalidate.ts';
import { storeSettledValue } from '../derivations/settled-value.ts';
import { defineCommand } from '../declarations/index.ts';
import type { LoadedModule } from '../loader.ts';
import { commandId, derivationId, factId, learnerId, type FactId, type Revision, type Tick } from '../declarations/ids.ts';
import type { Manifest, ManifestInput } from '../derivations/manifest.ts';
import { factWriter } from '../../test/fact-writer.ts';
import { noteModule } from '../../test/commands/fixture.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../test/learner-database.ts';
import { acknowledgeStartedWork, type WorkRef } from '../work/index.ts';
import { runEffect } from '../work/effects.ts';
import { eraseOriginal, LifecycleError } from '../lifecycle.ts';
import { newUlid } from '../work/identity.ts';
import type { Db, DbTransaction } from '../db/types.ts';
import { assertManifestAuth, proveAuthDisjoint, verifyManifestAuth } from './barrier.ts';
import { authCleanupSlot, executeAuthCleanup, runAuthCleanupBatch } from './p3.ts';

const learner = learnerId(newUlid());
const hooks = createPropagationHooks([]);
const write = (db: Db) => factWriter(db, { learner, purpose: 'storage' });
const factInput = (id: FactId, rev = 1, accessEpoch = '0', mode: 'following' | 'pinned' = 'following'): ManifestInput => ({
  kind: 'fact', id, rev: rev as Revision, accessEpoch: accessEpoch as Tick, mode,
});
const rangeInput = (slotType: string, watermark: string, members: readonly { slotKey: string; derivationId: string }[]): ManifestInput => ({
  kind: 'range', slotType, scope: { kp: 'K' }, watermark: watermark as Tick,
  members: members.map(member => ({ slotKey: member.slotKey, derivationId: derivationId(member.derivationId) })),
});
const manifest = (purpose: string, gatherTick: string, inputs: readonly ManifestInput[]): Manifest => ({
  version: 1, learner, purpose, gatherTick: gatherTick as Tick, inputs: [...inputs],
});
const settle = (tx: DbTransaction, tick: Tick,
  slotType: string, key: string, id: string, scope: Record<string, string>, value: string, source: Manifest, previous?: string) =>
  storeSettledValue(tx, tick, {
    kind: 'publish', slotType, key, id: derivationId(id), deriver: 'test/v1', scope, manifest: source,
    value: { kind: 'value', value }, previous: previous ? derivationId(previous) : null,
  }, hooks);

const scopedCommand = defineCommand({
  type: 'note.scope', destructive: true,
  schema: { parse(input: unknown) {
    const value = input as { id: string; rev: number; purpose: string[]; scoped?: string };
    if (!value || typeof value.id !== 'string' || !Number.isInteger(value.rev) || !Array.isArray(value.purpose)) {
      throw new Error('Invalid scoped purpose input');
    }
    return value;
  } },
  write: (_ctx, input) => [{
    kind: 'set_purpose', id: factId(input.id), expectedRev: input.rev as Revision, purpose: input.purpose,
    ...(input.scoped ? { scopedPurpose: input.scoped } : {}),
  }],
});

it.skipIf(!testDatabaseUrl)('maintains dependencies, scope intervals and projection watermarks, then resumes cleanup', () =>
  withLearnerDatabase(learner, async db => {
    const writer = write(db);
    const source = factId(newUlid()), other = factId(newUlid());
    await writer([
      { kind: 'create', id: source, factType: 'note.entry', data: { text: 'A' }, purpose: ['storage', 'teaching'] },
      { kind: 'create', id: other, factType: 'note.entry', data: { text: 'B' }, purpose: ['storage', 'teaching'] },
    ], 1);
    const gradeA = newUlid(), gradeB = newUlid(), range = newUlid(), summary = newUlid();
    let rangeTick = '';
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      await settle(tx, tick, 'p3.grade', 'a', gradeA, { kp: 'K' }, 'A', manifest('storage', tick, [factInput(source)]));
      await settle(tx, tick, 'p3.grade', 'b', gradeB, { kp: 'K' }, 'B', manifest('storage', tick, [factInput(other)]));
    }));
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      await tx.query("UPDATE slot_state SET evidence_eligible=true WHERE learner_id=$1 AND slot_type='p3.grade'", [learner]);
      rangeTick = tick;
      const rangeManifest = manifest('storage', tick, [rangeInput('p3.grade', tick, [
        { slotKey: 'a', derivationId: gradeA }, { slotKey: 'b', derivationId: gradeB },
      ])]);
      await settle(tx, tick, 'p3.range', 'k', range, {}, 'R', rangeManifest);
      await settle(tx, tick, 'p3.summary', 's', summary, {}, 'S',
        manifest('storage', tick, [factInput(source), ...rangeManifest.inputs]));
    }));
    const snapshot = <T>(run: Parameters<typeof db.snapshot<T>>[1]) => db.snapshot({ learner }, run);
    const dependencies = await snapshot(tx => tx.query<{
      output_key: string; output_version: string; input_kind: string; input_key: string; input_version: string;
      role: string; member_ordinal: number; scope_id: string | null; watermark: string | null;
    }>(`SELECT output_key, output_version, input_kind, input_key, input_version, role, member_ordinal, scope_id, watermark::text
        FROM dependency WHERE learner_id=$1 AND output_key=$2 ORDER BY input_ordinal, member_ordinal, role`, [learner, summary]));
    expect(dependencies.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ output_version: 'effective', input_kind: 'fact', input_key: source, input_version: '1', role: 'access' }),
      expect.objectContaining({ output_version: 'effective', input_kind: 'fact', input_key: source, input_version: '1', role: 'evidence' }),
      expect.objectContaining({ output_version: 'effective', input_kind: 'range', input_key: 'p3.grade', member_ordinal: 0 }),
      expect.objectContaining({ output_version: 'effective', input_kind: 'slot', input_key: '["p3.grade", "a"]',
        input_version: gradeA, member_ordinal: 1, scope_id: expect.any(String), watermark: rangeTick, role: 'access' }),
      expect.objectContaining({ output_version: 'effective', input_kind: 'slot', input_key: '["p3.grade", "b"]',
        input_version: gradeB, member_ordinal: 2, role: 'evidence' }),
    ]));
    const members = () => snapshot(tx => tx.query<{ slot_key: string; valid_from_tick: string; valid_to_tick: string | null; current_id: string | null; scope_version: number }>(
      `SELECT slot_key, valid_from_tick::text, valid_to_tick::text, current_id, scope_version FROM scope_member
       WHERE learner_id=$1 ORDER BY slot_key, valid_from_tick`, [learner]));
    expect((await members()).rows).toEqual([
      { slot_key: 'a', valid_from_tick: rangeTick, valid_to_tick: null, current_id: gradeA, scope_version: 1 },
      { slot_key: 'b', valid_from_tick: rangeTick, valid_to_tick: null, current_id: gradeB, scope_version: 1 },
    ]);
    const summaryManifest = manifest('storage', rangeTick, [factInput(source), rangeInput('p3.grade', rangeTick, [
      { slotKey: 'a', derivationId: gradeA }, { slotKey: 'b', derivationId: gradeB },
    ])]);
    const heads = () => snapshot(tx => tx.query<{ slot_key: string; derivation_id: string | null; lifecycle: string; coverage: string; validated_auth_tick: string }>(
      `SELECT slot_key, derivation_id, lifecycle, coverage, validated_auth_tick::text FROM projection_head
       WHERE learner_id=$1 ORDER BY slot_key`, [learner]));
    expect((await heads()).rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ slot_key: 'k', derivation_id: range, lifecycle: 'effective', coverage: 'complete', validated_auth_tick: '0' }),
      expect.objectContaining({ slot_key: 's', derivation_id: summary, lifecycle: 'effective', coverage: 'complete', validated_auth_tick: '0' }),
    ]));
    expect(await snapshot(tx => verifyManifestAuth(tx, [{ manifest: summaryManifest }]))).toMatchObject({ valid: true });
    let revokeTick = '';
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      revokeTick = tick;
      const changes = await applyFactWrites(tx, tick, [{ kind: 'set_purpose', id: source, expectedRev: 1 as Revision, purpose: ['storage'] }],
        { actor: 'learner', purpose: 'storage', commandId: commandId(newUlid()) },
        type => ({ type, schema: { parse: (value: unknown) => value } }));
      await hooks.onFactsChanged(tx, tick, changes);
    }));
    expect((await snapshot(tx => tx.query('SELECT auth_changed_tick::text FROM learners WHERE id=$1', [learner]))).rows)
      .toEqual([{ auth_changed_tick: revokeTick }]);
    const statuses = new Map((await snapshot(tx => tx.query<{ id: string; lifecycle: string }>(
      `SELECT id, lifecycle FROM derivations WHERE learner_id=$1 AND id=ANY($2::text[])`,
      [learner, [gradeA, gradeB, range, summary]]))).rows.map(row => [row.id, row.lifecycle]));
    expect(statuses).toEqual(new Map<string, string>([
      [gradeA, 'stale'], [gradeB, 'effective'], [range, 'stale'], [summary, 'stale'],
    ]));
    expect((await members()).rows).toEqual([
      { slot_key: 'a', valid_from_tick: rangeTick, valid_to_tick: revokeTick, current_id: gradeA, scope_version: 1 },
      { slot_key: 'a', valid_from_tick: revokeTick, valid_to_tick: null, current_id: null, scope_version: 2 },
      { slot_key: 'b', valid_from_tick: rangeTick, valid_to_tick: null, current_id: gradeB, scope_version: 1 },
    ]);
    expect(await snapshot(tx => verifyManifestAuth(tx, [{ manifest: summaryManifest }]))).toMatchObject({ valid: false });
    await expect(snapshot(tx => assertManifestAuth(tx, [{ manifest: summaryManifest }]))).rejects.toBeInstanceOf(LifecycleError);
    expect(await snapshot(tx => proveAuthDisjoint(tx, '0' as Tick, [source]))).toMatchObject({ disjoint: false, facts: [source] });
    expect(await snapshot(tx => proveAuthDisjoint(tx, '0' as Tick, [other]))).toMatchObject({ disjoint: true });
    const work = await snapshot(tx => tx.query<{ id: string; generation: string; requested_tick: string; state: string; execution_ref: string; spec: unknown }>(
      `SELECT id, generation::text, requested_tick::text, state, execution_ref, spec FROM work
       WHERE learner_id=$1 AND slot_type=$2 AND slot_key='v1'`, [learner, authCleanupSlot]));
    expect(work.rows[0]).toMatchObject({ requested_tick: revokeTick, state: 'ready' });
    const queue = await snapshot(tx => tx.query<{ state: string; generation: string }>(
      `SELECT state, generation::text FROM work_outbox WHERE learner_id=$1 AND work_id=$2 ORDER BY generation DESC LIMIT 1`,
      [learner, work.rows[0]!.id]));
    expect(queue.rows[0]).toEqual({ state: 'routed_pending', generation: work.rows[0]!.generation });
    const ref: WorkRef & { executionRef: string } = {
      learner, workId: work.rows[0]!.id, generation: work.rows[0]!.generation, executionRef: work.rows[0]!.execution_ref,
    };
    expect(await acknowledgeStartedWork(db, ref.executionRef, { deriver: authCleanupSlot })).toMatchObject({ workId: ref.workId });
    const first = await db.tx({ learner }, tx => runAuthCleanupBatch(tx, ref, 1));
    expect(first).toMatchObject({ processed: 1, done: false });
    const cursorAfterFirst = first!.cursorTick + ':' + first!.cursorOrdinal;
    expect((await snapshot(tx => tx.query(`SELECT validated_auth_tick::text FROM projection_head
      WHERE learner_id=$1 AND slot_key='b'`, [learner]))).rows).toEqual([{ validated_auth_tick: '0' }]);
    await expect(db.tx({ learner }, async tx => {
      await runAuthCleanupBatch(tx, ref, 1);
      throw new Error('interrupted cleanup');
    })).rejects.toThrow('interrupted cleanup');
    expect((await snapshot(tx => tx.query<{ tick: string; ordinal: string }>(
      `SELECT spec#>>'{authCleanup,cursorTick}' AS tick, spec#>>'{authCleanup,cursorOrdinal}' AS ordinal
       FROM work WHERE learner_id=$1 AND id=$2`, [learner, ref.workId]))).rows)
      .toEqual([{ tick: first!.cursorTick, ordinal: first!.cursorOrdinal }]);
    expect(cursorAfterFirst).toBe(first!.cursorTick + ':' + first!.cursorOrdinal);
    const done = await executeAuthCleanup(db, ref, 1);
    expect(done).toMatchObject({ done: true });
    expect((await snapshot(tx => tx.query<{ slot_key: string; validated_auth_tick: string; lifecycle: string }>(
      `SELECT slot_key, validated_auth_tick::text, lifecycle FROM projection_head WHERE learner_id=$1 ORDER BY slot_key`, [learner]))).rows)
      .toEqual([{ slot_key: 'b', validated_auth_tick: revokeTick, lifecycle: 'effective' }]);
    expect((await snapshot(tx => tx.query(`SELECT state FROM work WHERE learner_id=$1 AND id=$2`, [learner, ref.workId]))).rows)
      .toEqual([{ state: 'satisfied' }]);
    await expect(writer([{ kind: 'set_purpose', id: source, expectedRev: 2 as Revision, purpose: ['storage', 'teaching'] }], 2)).resolves.toBeDefined();
    expect((await snapshot(tx => tx.query(`SELECT lifecycle FROM derivations WHERE learner_id=$1 AND id=$2`, [learner, gradeA]))).rows)
      .toEqual([{ lifecycle: 'stale' }]);
    expect((await snapshot(tx => tx.query(`SELECT state, generation::text FROM work WHERE learner_id=$1 AND id=$2`, [learner, ref.workId]))).rows)
      .toEqual([{ state: 'ready', generation: '2' }]);
  }));

it.skipIf(!testDatabaseUrl)('batch revalidation matches single checks across scoped purpose, pinned, asof and moving ranges', () =>
  withLearnerDatabase(learner, async db => {
    const writer = write(db);
    const fact = factId(newUlid()), member = factId(newUlid());
    await writer([
      { kind: 'create', id: fact, factType: 'note.entry', data: { text: 'scoped' },
        purpose: ['storage', 'teaching', 'background-research'] },
      { kind: 'create', id: member, factType: 'note.entry', data: { text: 'member' }, purpose: ['storage', 'teaching'] },
    ], 1);
    const module = noteModule();
    const handler = createCommandHandler(db, {
      modules: [{ ...module, commands: new Map(module.commands).set(scopedCommand.type, scopedCommand) } as LoadedModule],
      hooks: { onFactsChanged: async () => {} },
    });
    await handler({ learner, actor: 'learner', purpose: 'storage', type: 'note.scope', id: commandId(newUlid()),
      input: { id: fact, rev: 1, purpose: ['storage', 'teaching'], scoped: 'background-research' } });
    const oldMember = newUlid(), current = newUlid(), range = newUlid();
    let at = '';
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      at = tick;
      await tx.query("UPDATE slot_state SET evidence_eligible=true WHERE learner_id=$1 AND slot_type='p3.member'", [learner]);
      await settle(tx, tick, 'p3.member', 'm', oldMember, { kp: 'K' }, 'old', manifest('storage', tick, [factInput(member, 1, '0', 'following')]));
      await settle(tx, tick, 'p3.member', 'm', current, { kp: 'K' }, 'new', manifest('storage', tick, [factInput(member, 1, '0', 'following')]), oldMember);
      await tx.query("UPDATE slot_state SET evidence_eligible=true WHERE learner_id=$1 AND slot_type='p3.member'", [learner]);
      await settle(tx, tick, 'p3.range', 'r', range, {}, 'R', manifest('storage', tick, [rangeInput('p3.member', tick, [
        { slotKey: 'm', derivationId: current },
      ])]));
    }));
    const scopedFollowing = manifest('storage', at, [factInput(fact, 1, '0', 'following')]);
    const scopedDenied = manifest('background-research', at, [factInput(fact, 1, '0', 'following')]);
    const pinnedOld = manifest('storage', at, [factInput(fact, 1, '0', 'pinned')]);
    const pinnedCurrent = manifest('storage', at, [factInput(fact, 1, '1', 'pinned')]);
    const followingOld = manifest('storage', at, [{ kind: 'slot', slotType: 'p3.member', slotKey: 'm',
      derivationId: derivationId(oldMember), mode: 'following' }]);
    const asofOld = manifest('storage', at, [{ kind: 'slot', slotType: 'p3.member', slotKey: 'm',
      derivationId: derivationId(oldMember), mode: 'asof' }]);
    const movingRange = manifest('storage', at, [rangeInput('p3.member', at, [
      { slotKey: 'm', derivationId: current },
    ])]);
    const tests = [scopedFollowing, scopedDenied, pinnedOld, pinnedCurrent, followingOld, asofOld, movingRange];
    const snapshot = <T>(run: Parameters<typeof db.snapshot<T>>[1]) => db.snapshot({ learner }, run);
    const batch = await snapshot(tx => revalidateManifestBatch(tx, tests.map(item => ({ manifest: item }))));
    const single = [];
    for (const item of tests) single.push(await snapshot(tx => revalidateManifest(tx, item)));
    expect(batch).toEqual(single);
    expect(batch.map(verdict => verdict.kind === 'valid' ? verdict.freshness : 'invalid')).toEqual([
      'current', 'invalid', 'invalid', 'current', 'invalid', 'behind', 'current',
    ]);
  }));

it.skipIf(!testDatabaseUrl)('tracks high-fanout submission and batched reverse-dependency cleanup progress', () =>
  withLearnerDatabase(learner, async db => {
    const writer = write(db);
    const sources = [factId(newUlid()), factId(newUlid()), factId(newUlid())];
    await writer(sources.map((id, index) => ({
      kind: 'create' as const, id, factType: 'note.entry', data: { text: String(index) }, purpose: ['storage', 'teaching'],
    })), 1);
    const derivations: string[] = [];
    let tickValue = '';
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      tickValue = tick;
      for (const source of sources) {
        for (let i = 0; i < 24; i++) {
          const id = newUlid();
          derivations.push(id);
          await settle(tx, tick, 'p3.hot', `${source}-${i}`, id, {}, 'H', manifest('storage', tick, [factInput(source)]));
        }
      }
    }));
    let revokeTick = '';
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      revokeTick = tick;
      const changes = await applyFactWrites(tx, tick, sources.map(id => ({
        kind: 'set_purpose' as const, id, expectedRev: 1 as Revision, purpose: ['storage'],
      })), { actor: 'learner', purpose: 'storage', commandId: commandId(newUlid()) },
      type => ({ type, schema: { parse: (value: unknown) => value } }));
      await hooks.onFactsChanged(tx, tick, changes);
    }));
    expect((await db.query(`SELECT count(*)::int AS n FROM derivations WHERE learner_id=$1 AND id=ANY($2::text[])
      AND lifecycle='stale' AND invalidated_tick=$3::bigint`, [learner, derivations, revokeTick])).rows).toEqual([{ n: 72 }]);
    const work = (await db.query<{ id: string; generation: string; execution_ref: string }>(
      `SELECT id, generation::text, execution_ref FROM work WHERE learner_id=$1 AND slot_type=$2`,
      [learner, authCleanupSlot])).rows[0]!;
    const ref: WorkRef & { executionRef: string } = {
      learner, workId: work.id, generation: work.generation, executionRef: work.execution_ref,
    };
    await acknowledgeStartedWork(db, ref.executionRef, { deriver: authCleanupSlot });
    const pages = [];
    for (let i = 0; i < 3; i++) {
      const page = await db.tx({ learner }, tx => runAuthCleanupBatch(tx, ref, 2));
      if (!page) break;
      pages.push(page);
      if (page.done) break;
    }
    expect(pages.map(page => [page.processed, page.affected, page.done])).toEqual([[2, 48, false], [1, 24, true]]);
    expect((await db.query(`SELECT count(*)::int AS n FROM projection_head WHERE learner_id=$1`, [learner])).rows).toEqual([{ n: 0 }]);
    expect(tickValue).not.toBe('');
  }));

it.skipIf(!testDatabaseUrl)('fences effect dispatch, old handles and erasure cleanup after revocation or grant epoch changes', () =>
  withLearnerDatabase(learner, async db => {
    const writer = write(db);
    const source = factId(newUlid()), derived = newUlid();
    await writer([{ kind: 'create', id: source, factType: 'note.entry', data: { text: 'live' }, purpose: ['storage', 'teaching'] }], 1);
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      await settle(tx, tick, 'p3.effect', 'e', derived, {}, 'E', manifest('teaching', tick, [factInput(source)]));
    }));
    const effectManifest = manifest('teaching', '2', [factInput(source)]);
    const invoke = async (_id: string, checkDispatch: (tx: DbTransaction) => Promise<void>) => {
      await db.tx({ learner }, checkDispatch);
      return { ok: true };
    };
    const request = { learner, ownerKind: 'session' as const, ownerId: newUlid(), stepKey: 'send', label: 'test-send', input: { text: 'out' } };
    const actor = {
      actor: 'learner' as const, purpose: 'teaching', maySend: () => true, defaultPreset: 'ref' as const,
      presets: new Map([['ref', (fact: { ref: unknown }) => fact.ref]]),
    };
    const handler = createCommandHandler(db, { modules: [noteModule()], hooks: { onFactsChanged: async () => {} } });
    const bus = createBusScope({ learner, db }, actor, handler);
    const opened = await bus.resolve([{ id: source, mode: 'following' }], 'ref', { materializeThresholdBytes: 1 });
    const handleId = Object.keys(opened.handles ?? {})[0]! as `@res_${string}`;
    expect(await bus.openHandle!(handleId)).toBeDefined();
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { started = resolve; });
    const inFlight = runEffect(db, { ...request, ownerId: newUlid() }, async (id, checkDispatch) => {
      started();
      await gate;
      await db.tx({ learner }, checkDispatch);
      return { ok: true };
    }, undefined, { manifest: effectManifest });
    await reached;
    let revoked = '';
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      revoked = tick;
      const changes = await applyFactWrites(tx, tick, [{ kind: 'set_purpose', id: source, expectedRev: 1 as Revision, purpose: ['storage'] }],
        { actor: 'learner', purpose: 'storage', commandId: commandId(newUlid()) },
        type => ({ type, schema: { parse: (value: unknown) => value } }));
      await hooks.onFactsChanged(tx, tick, changes);
    }));
    release();
    await expect(inFlight).rejects.toMatchObject({ code: 'auth_barrier_stale' });
    const calls: string[] = [];
    await expect(runEffect(db, request, async (id, check) => {
      calls.push(id);
      return invoke(id, check);
    }, undefined, { manifest: effectManifest })).rejects.toMatchObject({ code: 'auth_barrier_stale' });
    expect(calls).toEqual([]);
    expect(await bus.openHandle!(handleId)).toBeUndefined();
    expect((await db.snapshot({ learner }, tx => tx.query(`SELECT lifecycle FROM derivations WHERE learner_id=$1 AND id=$2`, [learner, derived]))).rows)
      .toEqual([{ lifecycle: 'stale' }]);
    await writer([{ kind: 'set_purpose', id: source, expectedRev: 2 as Revision, purpose: ['storage', 'teaching'] }], 2);
    expect(await bus.openHandle!(handleId)).toBeUndefined();
    expect(revoked).not.toBe('');
    const selection = factId(newUlid());
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      await applyFactWrites(tx, tick, [{ kind: 'create', id: selection, factType: 'capture.externalSelection', purpose: ['storage'],
        data: { id: selection, root: { kind: 'page', id: 'p' }, preset: 'learning', active: true,
          recipients: [{ id: learner, purpose: 'teaching' }],
          continuity: [{ id: learner, purpose: 'storage', sinceEpoch: '1' }, { id: learner, purpose: 'teaching', sinceEpoch: '1' }] } }],
        { actor: 'learner', purpose: 'storage', commandId: commandId(newUlid()) },
        type => ({ type, schema: { parse: (value: unknown) => value } }));
      const row = await tx.query<{ generation: string; requested_tick: string }>(
        'SELECT generation::text, requested_tick::text FROM work WHERE learner_id=$1 AND slot_type=$2', [learner, authCleanupSlot]);
      expect(row.rows[0]).toMatchObject({ requested_tick: String(tick) });
    }));
    const erased = factId(newUlid());
    await writer([{ kind: 'create', id: erased, factType: 'note.entry', data: { text: 'erase' }, purpose: ['storage', 'teaching'] }], 3);
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      await tx.insert('erasure_requests', { learner_id: learner, request_id: commandId(newUlid()), root_id: erased, expected_rev: 1, generation: tick });
    }));
    for (const table of ['scope_member', 'projection_head']) {
      expect((await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE learner_id=$1`, [learner])).rows).toEqual([{ n: 0 }]);
    }
    expect((await db.query(`SELECT count(*)::int AS n FROM dependency
      WHERE learner_id=$1 AND (output_key=$2 OR input_key=$2)`, [learner, erased])).rows).toEqual([{ n: 0 }]);
    expect((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM dependency WHERE learner_id=$1 AND input_key=$2`,
      [learner, source])).rows[0]!.n).toBeGreaterThan(0);
  }));


it.skipIf(!testDatabaseUrl)('keeps behind watermarks and treats erase and memory holds as auth overlapping', () =>
  withLearnerDatabase(learner, async db => {
    const writer = write(db);
    const source = factId(newUlid()), erased = factId(newUlid()), hold = factId(newUlid());
    await writer([
      { kind: 'create', id: source, factType: 'note.entry', data: { text: 'A' }, purpose: ['storage', 'teaching'] },
      { kind: 'create', id: erased, factType: 'note.entry', data: { text: 'E' }, purpose: ['storage'] },
    ], 1);
    const derived = newUlid();
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      await settle(tx, tick, 'p3.behind', 'h', derived, {}, 'V', manifest('storage', tick, [factInput(source)]));
    }));
    const head = () => db.snapshot({ learner }, tx => tx.query<{ lifecycle: string; freshness: string; validated_auth_tick: string }>(
      `SELECT lifecycle, freshness, validated_auth_tick::text FROM projection_head
       WHERE learner_id=$1 AND derivation_id=$2`, [learner, derived]));
    expect((await head()).rows).toEqual([{ lifecycle: 'effective', freshness: 'current', validated_auth_tick: '0' }]);
    await db.tx({ learner }, tx => tx.withLearnerWrite(async () => {
      await tx.query("UPDATE derivations SET freshness='behind' WHERE learner_id=$1 AND id=$2", [learner, derived]);
    }));
    expect((await head()).rows).toEqual([{ lifecycle: 'effective', freshness: 'behind', validated_auth_tick: '0' }]);
    const since = String((await db.snapshot({ learner }, tx => tx.query<{ clock: string }>(
      'SELECT clock::text FROM learners WHERE id=$1', [learner]))).rows[0]!.clock);
    await writer([{ kind: 'create', id: hold, factType: 'companion.memoryHold', data: { target: source, held: true },
      purpose: ['storage'] }], 2);
    expect(await db.snapshot({ learner }, tx => proveAuthDisjoint(tx, since as Tick, [source]))).toMatchObject({
      disjoint: false, facts: [source],
    });
    expect(await db.snapshot({ learner }, tx => proveAuthDisjoint(tx, since as Tick, [erased]))).toMatchObject({ disjoint: true });
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      await tx.insert('erasure_requests', { learner_id: learner, request_id: commandId(newUlid()), root_id: erased,
        expected_rev: 1, generation: tick });
    }));
    expect(await db.snapshot({ learner }, tx => proveAuthDisjoint(tx, '0' as Tick, [source]))).toMatchObject({ disjoint: false });
  }));

it.skipIf(!testDatabaseUrl)('cleans nested dependency closure and indexes members added after an empty range', () =>
  withLearnerDatabase(learner, async db => {
    const writer = write(db);
    const source = factId(newUlid()), other = factId(newUlid());
    await writer([
      { kind: 'create', id: source, factType: 'note.entry', data: { text: 'A' }, purpose: ['storage', 'teaching'] },
      { kind: 'create', id: other, factType: 'note.entry', data: { text: 'B' }, purpose: ['storage', 'teaching'] },
    ], 1);
    const one = newUlid(), two = newUlid(), three = newUlid(), unrelated = newUlid();
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      const slot = (type: string, key: string, id: string): ManifestInput => ({
        kind: 'slot', slotType: type, slotKey: key, derivationId: derivationId(id), mode: 'following',
      });
      await settle(tx, tick, 'p3.chain', 'one', one, {}, '1', manifest('storage', tick, [factInput(source)]));
      await settle(tx, tick, 'p3.chain', 'two', two, {}, '2', manifest('storage', tick, [slot('p3.chain', 'one', one)]));
      await settle(tx, tick, 'p3.chain', 'three', three, {}, '3', manifest('storage', tick, [slot('p3.chain', 'two', two)]));
      await settle(tx, tick, 'p3.other', 'u', unrelated, {}, 'U', manifest('storage', tick, [factInput(other)]));
    }));
    let revokeTick = '';
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      revokeTick = String(tick);
      await applyFactWrites(tx, tick, [{ kind: 'set_purpose', id: source, expectedRev: 1 as Revision, purpose: ['storage'] }],
        { actor: 'learner', purpose: 'storage', commandId: commandId(newUlid()) },
        type => ({ type, schema: { parse: (value: unknown) => value } }));
    }));
    const work = (await db.query<{ id: string; generation: string; execution_ref: string }>(
      `SELECT id, generation::text, execution_ref FROM work WHERE learner_id=$1 AND slot_type=$2`, [learner, authCleanupSlot])).rows[0]!;
    const ref: WorkRef & { executionRef: string } = {
      learner, workId: work.id, generation: work.generation, executionRef: work.execution_ref,
    };
    await acknowledgeStartedWork(db, ref.executionRef, { deriver: authCleanupSlot });
    expect(await executeAuthCleanup(db, ref, 2)).toMatchObject({ done: true });
    const ticks = async () => Object.fromEntries((await db.query<{ derivation_id: string; validated_auth_tick: string }>(
      `SELECT derivation_id, validated_auth_tick::text FROM projection_head WHERE learner_id=$1`, [learner])).rows
      .map(row => [row.derivation_id, row.validated_auth_tick]));
    expect(await ticks()).toEqual({ [one]: '0', [two]: '0', [three]: '0', [unrelated]: revokeTick });
    const grade = newUlid(), range = newUlid();
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      await settle(tx, tick, 'p3.late', 'k', range, { kp: 'K' }, 'R', manifest('storage', tick, [rangeInput('p3.late', tick, [])]));
      await settle(tx, tick, 'p3.late', 'z', grade, { kp: 'K' }, 'Z', manifest('storage', tick, [factInput(source)]));
      await tx.query("UPDATE slot_state SET evidence_eligible=true WHERE learner_id=$1 AND slot_type='p3.late' AND slot_key='z'", [learner]);
    }));
    expect((await db.query<{ slot_key: string }>(`SELECT slot_key FROM scope_member
      WHERE learner_id=$1 AND slot_type='p3.late' AND slot_key='z' AND valid_to_tick IS NULL`, [learner])).rows)
      .toEqual([{ slot_key: 'z' }]);
  }));


it.skipIf(!testDatabaseUrl)('erases real payloads and rebuilds shadow without resurrecting tombstoned dependency or scope members', () =>
  withLearnerDatabase(learner, async db => {
    const writer = write(db);
    const source = factId(newUlid()), erased = factId(newUlid());
    await writer([
      { kind: 'create', id: source, factType: 'note.entry', data: { text: 'S' }, purpose: ['storage', 'teaching'] },
      { kind: 'create', id: erased, factType: 'note.entry', data: { text: 'E' }, purpose: ['storage', 'teaching'] },
    ], 1);
    const grade = newUlid(), range = newUlid();
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      await settle(tx, tick, 'p3.eraseGrade', erased, grade, { kp: 'K' }, 'E', manifest('storage', tick, [factInput(erased)]));
      await tx.query("UPDATE slot_state SET evidence_eligible=true WHERE learner_id=$1 AND slot_type='p3.eraseGrade'", [learner]);
      await settle(tx, tick, 'p3.eraseRange', 'r', range, {}, 'R',
        manifest('storage', tick, [rangeInput('p3.eraseGrade', tick, [{ slotKey: erased, derivationId: grade }])]));
    }));
    const residue = async () => JSON.stringify([
      ...(await db.query('SELECT * FROM dependency WHERE learner_id=$1', [learner])).rows,
      ...(await db.query('SELECT * FROM scope_member WHERE learner_id=$1', [learner])).rows,
    ]);
    expect(await residue()).toContain(erased);
    await eraseOriginal(db, { learner },
      { actor: 'learner', root: erased, expectedRev: 1, requestId: commandId(newUlid()), confirmed: true },
      async () => ({ ids: [erased], commandTypes: [] }), async () => {});
    expect((await db.query('SELECT id FROM tombstones WHERE learner_id=$1 AND kind=$2', [learner, 'fact'])).rows)
      .toEqual([{ id: erased }]);
    expect(await residue()).not.toContain(erased);
    const work = (await db.query<{ id: string; generation: string }>(
      `SELECT id, generation::text FROM work WHERE learner_id=$1 AND slot_type='kernel.projectionShadow'
       AND state='ready' ORDER BY generation DESC LIMIT 1`, [learner])).rows[0]!;
    expect((await db.query<{ ok: boolean }>('SELECT rebuild_shadow($1,$2,$3) ok',
      [learner, work.id, work.generation])).rows[0]!.ok).toBe(true);
    expect(await residue()).not.toContain(erased);
  }));

it.skipIf(!testDatabaseUrl)('indexes fact source dependencies before retrieval refresh in one multi-write command', () =>
  withLearnerDatabase(learner, async db => {
    const writer = write(db);
    const source = factId(newUlid()), dependent = factId(newUlid());
    const data = (title: string, rev = 1, epoch = '0') => ({ kind: 'concept', title, aliases: [], blocks: [],
      basis: [{ id: source, rev, epoch }] });
    await writer([
      { kind: 'create', id: source, factType: 'activity.textMaterial', data: { title: '材料', text: 'X' }, purpose: ['storage'] },
      { kind: 'create', id: dependent, factType: 'content.asset', data: data('甲'), purpose: ['storage', 'teaching'] },
    ], 1);
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      await applyFactWrites(tx, tick, [
        { kind: 'correct', id: dependent, expectedRev: 1 as Revision, data: data('乙', 2, '1') },
        { kind: 'set_purpose', id: source, expectedRev: 1 as Revision, purpose: ['storage', 'teaching'] },
      ], { actor: 'learner', purpose: 'storage', commandId: commandId(newUlid()) },
      type => ({ type, schema: { parse: (value: unknown) => value } }));
    }));
    expect((await db.query<{ fact_id: string; fact_type: string; rev: number; source_ids: string[] }>(
      'SELECT fact_id, fact_type, rev, source_ids FROM retrieval_index WHERE learner_id=$1 AND fact_id=$2',
      [learner, dependent])).rows)
      .toEqual([{ fact_id: dependent, fact_type: 'content.asset', rev: 2, source_ids: [source] }]);
  }));

it.skipIf(!testDatabaseUrl)('deletes same-tick scope members that stop matching through slot and range triggers', () =>
  withLearnerDatabase(learner, async db => {
    const scopeId = (await db.query<{ id: string }>(
      `SELECT kernel_scope_id('p3.tick','storage','{"kp":"K"}'::jsonb) AS id`)).rows[0]!.id;
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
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
    }));
  }));


it.skipIf(!testDatabaseUrl)('moves a normally invalidated candidate head from candidate/pending to stale/gap', () =>
  withLearnerDatabase(learner, async db => {
    const writer = write(db);
    const source = factId(newUlid()), candidate = newUlid();
    await writer([{ kind: 'create', id: source, factType: 'note.entry', data: { text: 'A' }, purpose: ['storage', 'teaching'] }], 1);
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      await tx.insert('derivations', { learner_id: learner, id: candidate, slot_type: 'p3.candidate', slot_key: 'c',
        deriver: 'test/v1', scope_keys: '{}', value: null, lifecycle: 'candidate', freshness: 'current',
        gather_tick: tick, effective_tick: null, manifest: JSON.stringify(manifest('storage', tick, [factInput(source)])),
        is_shadow: false });
    }));
    const head = () => db.snapshot({ learner }, tx => tx.query<{ lifecycle: string; coverage: string }>(
      `SELECT lifecycle, coverage FROM projection_head WHERE learner_id=$1 AND derivation_id=$2`, [learner, candidate]));
    expect((await head()).rows).toEqual([{ lifecycle: 'candidate', coverage: 'pending' }]);
    await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
      const changes = await applyFactWrites(tx, tick, [{ kind: 'correct', id: source, expectedRev: 1 as Revision, data: { text: 'B' } }],
        { actor: 'learner', purpose: 'storage', commandId: commandId(newUlid()) },
        type => ({ type, schema: { parse: (value: unknown) => value } }));
      await hooks.onFactsChanged(tx, tick, changes);
    }));
    expect((await head()).rows).toEqual([{ lifecycle: 'stale', coverage: 'gap' }]);
  }));

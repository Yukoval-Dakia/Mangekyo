import { migrationInsertScope } from '../db/insert.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../test/learner-database.ts';
import { aroundEach, describe, expect, it, vi } from 'vitest';
import { effectBudgetUsage, EffectBudgetExceeded, EffectIdentityMismatch, expireResearchAnalysis, recordLocalRead } from './effects.ts';
import type { Db, DbTransaction } from '../db/types.ts';
import { commandId, factId, learnerId, type FactId, type Tick } from '../declarations/ids.ts';
import type { Json, Outcome } from '../declarations/types.ts';
import { gatherSnapshot } from '../derivations/gather.ts';
import { applyKernelSchema, kernelSchemaStatements, workerStorage } from '../schema.ts';
import { eraseOriginal } from '../lifecycle.ts';
import { newUlid } from './identity.ts';
import { bindSessionPayloadSources, bindWorkPayload } from './payload.ts';
import { checkTodoTriggers, completeTodo, deferDispatchedTodo, emitTodo, maxTodoHops, newFactWatermark, readTodo, updateOrCancelTodo, type TodoInput } from './todos.ts';
import { acknowledgeStartedWork, cancelWork, failWork, finishWork, registerWorkWait, relayPending, requestWork, runEffect, wakeWaitingWork, type WorkRef } from './index.ts';

const learner = learnerId('01KFS4AAA00000000000000000');
const legacyWorkSchema = async (db: Db) => { for (const s of kernelSchemaStatements) await db.query(s); };

describe.skipIf(!testDatabaseUrl)('Durable work in PostgreSQL', () => {
  let db: Db;
  aroundEach(run => withLearnerDatabase(learner, async database => { db = database; await applyKernelSchema(db); await run(); }, { initialize: legacyWorkSchema }));

  const authorPricing = { route: 'one', limitUsdMicros: 40, reserveUsdMicros: 10, actualUsdMicros: () => 10, workStages: { followups: ['solve-0', 'solve-1'] } };
  const write = <T>(run: (tx: DbTransaction, tick: Tick) => Promise<T>) => db.tx({ learner }, tx => tx.withLearnerWrite(tick => run(tx, tick)));
  const usage = () => db.snapshot({ learner }, effectBudgetUsage);
  const slot = (key: string) => ({ learner, type: 'test.grade', key }), scope = { knowledgePoint: 'K' };
  const addSlot = (key: string, eligible = false) => db.tx({ learner }, tx => tx.insert('slot_state', { learner_id: learner, slot_type: 'test.grade', slot_key: key, scope_keys: JSON.stringify(scope), evidence_eligible: eligible }));
  const request = (slotKey: string) => write((tx, tick) => requestWork(tx, tick, { slotType: 'test.grade', slotKey, deriver: 'derive' }));
  const gatherRange = () => gatherSnapshot(db, { learner, purpose: 'study' }, async ctx => ({ kind: 'input', data: (await ctx.read.range('test.grade', scope)).members.map(m => m.outcome), effects: [] }));
  const register = (ref: WorkRef, snapshot: Awaited<ReturnType<typeof gatherRange>>) => db.tx({ learner }, tx => registerWorkWait(tx, ref, snapshot.waits));
  const newTodoSource = () => ({ id: newUlid(), revision: 1, accessEpoch: '0' });
  const todoDefaults = { goal: 'Review', trigger: { kind: 'immediate' }, workerProfile: 'deterministic_compute', refs: [], autonomyTier: 1, budgetCap: 0, settingsRevision: 1, expiresAtMs: 50 } satisfies Omit<TodoInput, 'dedupKey' | 'sourceFactRev'>;
  const submitTodo = (spec: TodoInput, eligible: Parameters<typeof emitTodo>[4], route?: Parameters<typeof emitTodo>[5]) => write((tx, tick) => emitTodo(tx, tick, spec, 1, eligible, route));
  const erase = (root: FactId) => eraseOriginal(db, { learner }, { actor: 'learner', confirmed: true, requestId: commandId(newUlid()), root, expectedRev: 1 }, async () => ({ ids: [root], commandTypes: [] }), async () => {});

  const preparePricedTodo = (key: string, comparison?: FactId) => {
    const source = factId(newUlid()), now = Date.now(), ref = (id: FactId) => ({ id, revision: 1, accessEpoch: '0' });
    return write(async (tx, tick) => {
      if (comparison) await tx.insert('facts', { learner_id: learner, id: comparison, type: 'test.original', current_rev: 1, created_tick: tick, changed_tick: tick });
      const todo = await emitTodo(tx, tick, { dedupKey: key, goal: key, trigger: { kind: 'immediate' }, workerProfile: 'question_author', sourceFactRev: ref(source), refs: comparison ? [ref(comparison)] : [], autonomyTier: 1, budgetCap: 30, settingsRevision: 1, expiresAtMs: now + 60_000 }, now, async () => true);
      const work = { learner, workId: todo!.id, generation: '1' };
      expect(await bindWorkPayload(tx, work, comparison ? [source, comparison] : [source], { factId: factId(newUlid()), commandId: commandId(newUlid()) })).toBe(true);
      return { source, work };
    });
  };
  const publish = (tx: DbTransaction, key: string, outcome: Outcome<Json>) => tx.withLearnerWrite(async tick => {
    const id = newUlid();
    await tx.insert('derivations', { id, learner_id: learner, slot_type: 'test.grade', slot_key: key, deriver: 'derive', lifecycle: 'effective', freshness: 'current', gather_tick: tick, effective_tick: tick, manifest: JSON.stringify({ version: 1, learner, purpose: 'study', gatherTick: tick, inputs: [] }), scope_keys: JSON.stringify(scope), value: JSON.stringify(outcome) });
    await tx.query("UPDATE slot_state SET current_id = $3, last_id = $3, changed_tick = $4 WHERE learner_id = $1 AND slot_type = 'test.grade' AND slot_key = $2", [learner, key, id, tick]);
    return wakeWaitingWork(tx, tick, slot(key));
  });
  async function race(first: (tx: DbTransaction) => Promise<unknown>, second: () => Promise<unknown>) {
    const entered = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
    const held = db.tx({ learner }, async tx => {
      const result = await first(tx);
      entered.resolve((await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid);
      await release.promise;
      return result;
    });
    void held.catch(entered.reject);
    let contender: Promise<unknown> | undefined;
    try {
      const pid = await entered.promise;
      contender = second();
      await vi.waitFor(async () => expect((await db.query<{ blocked: boolean }>('SELECT EXISTS (SELECT FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS blocked', [pid])).rows[0]?.blocked).toBe(true));
    } finally { release.resolve(); await Promise.all([held, contender]); }
  }

  it('records session sources once on replay and authorizes/replays local reads and durable effects', async () => {
    const ownerId = newUlid(), source = factId(newUlid());
    await addSlot(ownerId);
    const ref = await request(ownerId), effect = { learner, ownerKind: 'session', ownerId, stepKey: 'old', label: 'teaching-model', input: {} } as const;
    const send = vi.fn(async () => 'first reply'), clock = async () => BigInt((await db.query<{ clock: string }>('SELECT clock::text FROM learners WHERE id=$1', [learner])).rows[0]!.clock);
    const original = await runEffect(db, effect, send), before = await clock();
    const replay = () => runEffect(db, effect, send, tx => bindSessionPayloadSources(tx, ref, [source]));
    await expect(replay()).resolves.toEqual(original);
    expect([await clock(), (await db.query('SELECT payload_sources FROM work WHERE id=$1', [ref.workId])).rows]).toEqual([before + 1n, [{ payload_sources: [source] }]]);
    await expect(replay()).resolves.toEqual(original);
    expect([await clock(), send.mock.calls.length]).toEqual([before + 1n, 1]);

    const step = { learner, ownerKind: 'session' as const, ownerId: 'turn', stepKey: '1', label: 'local:search', input: { query: 'old' } }, allow = async () => {};
    await expect(recordLocalRead(db, step, async () => { throw new Error('interrupted'); }, allow)).rejects.toThrow('interrupted');
    const read = vi.fn(async () => 'original');
    expect([await Promise.all([recordLocalRead(db, step, read, allow), recordLocalRead(db, step, read, allow)]), read.mock.calls.length]).toEqual([['original', 'original'], 1]);
    await expect(recordLocalRead(db, step, read, async () => { throw new Error('revoked'); })).rejects.toThrow('revoked');
    await expect(recordLocalRead(db, { ...step, input: { query: 'new' } }, read, allow)).rejects.toThrow('does not match');

    const req2 = { learner, ownerKind: 'session', ownerId: 'session', stepKey: 'answer', label: 'model', input: {} } as const;
    const entered = Promise.withResolvers<string>(), complete = Promise.withResolvers<string>(), invoke = vi.fn(async (id: string) => { entered.resolve(id); return complete.promise; }), deny = () => { throw new Error('denied'); };
    await expect(runEffect(db, req2, invoke, deny)).rejects.toThrow('denied');
    const running = runEffect(db, req2, invoke), providerEffectId = await entered.promise;
    expect(await runEffect(db, req2, invoke)).toEqual({ kind: 'unknown', providerEffectId });
    complete.resolve('answer');
    expect([await running, await runEffect(db, req2, invoke), invoke.mock.calls.length]).toEqual([{ kind: 'done', result: 'answer' }, { kind: 'done', result: 'answer' }, 1]);
    await expect(runEffect(db, req2, invoke, deny)).rejects.toThrow('denied');
  });

  it('PRD §9.5 serializes priced effects, charges once and holds unknown amounts across changed limits', async () => {
    const req = { learner, ownerKind: 'session', ownerId: newUlid(), label: 'test-scout', input: { route: 'one' } } as const;
    const pricing = { route: 'one', limitUsdMicros: 100, reserveUsdMicros: 60, actualUsdMicros: (r: Json) => typeof r === 'number' ? r : null };
    const sending = Promise.withResolvers<void>(), reply = Promise.withResolvers<Json>(), invoke = vi.fn(async () => { sending.resolve(); return reply.promise; });
    const first = { ...req, stepKey: 'known' }, second = { ...req, stepKey: 'unreported' };
    const running = runEffect(db, first, invoke, undefined, undefined, pricing);
    void running.catch(sending.reject);
    try {
      await sending.promise;
      expect(await usage()).toEqual({ held: 60n, settled: 0n });
      await expect(runEffect(db, second, invoke, undefined, undefined, pricing)).rejects.toBeInstanceOf(EffectBudgetExceeded);
      expect(await runEffect(db, first, invoke, undefined, undefined, pricing)).toMatchObject({ kind: 'unknown', inFlight: true });
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally { reply.resolve(30); await running; }
    expect([await usage(), await runEffect(db, first, invoke, undefined, undefined, pricing)]).toEqual([{ held: 0n, settled: 30n }, { kind: 'done', result: 30 }]);
    await expect(runEffect(db, { ...first, input: { route: 'two' } }, invoke, undefined, undefined, pricing)).rejects.toBeInstanceOf(EffectIdentityMismatch);

    const unreported = vi.fn(async () => ({ decision: 'no_action' }));
    await runEffect(db, second, unreported, undefined, undefined, pricing);
    await runEffect(db, second, unreported, undefined, undefined, pricing);
    expect([unreported.mock.calls.length, await usage()]).toEqual([1, { held: 60n, settled: 30n }]);

    const lost = { ...req, stepKey: 'lost' }, noReply = vi.fn(async () => { throw new Error('connection lost'); }), increased = { ...pricing, limitUsdMicros: 150 };
    const unknown = await runEffect(db, lost, noReply, undefined, undefined, increased);
    expect([unknown.kind, await runEffect(db, lost, noReply, undefined, undefined, increased), noReply.mock.calls.length, await usage()]).toEqual(['unknown', unknown, 1, { held: 120n, settled: 30n }]);

    const dispatch = vi.fn(async () => null), remaining = { ...pricing, limitUsdMicros: 210 };
    const attempts = await Promise.allSettled(['parallel-a', 'parallel-b'].map(stepKey => runEffect(db, { ...req, stepKey }, dispatch, undefined, undefined, remaining)));
    expect(attempts.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(attempts).toContainEqual({ status: 'rejected', reason: expect.any(EffectBudgetExceeded) });
    expect([dispatch.mock.calls.length, await usage()]).toEqual([1, { held: 180n, settled: 30n }]);
  });

  it.each([false, true])('reserves all author stages before send and replays the receipt (interrupted: %s)', async interrupted => {
    const prepare = async (key: string) => { const { source, work } = await preparePricedTodo(key); return { learner, ownerKind: 'derivation', ownerId: source, label: 'priced-test', stepKey: 'author', input: {}, payloadWork: work } as const; };
    const req = await prepare('author-a'), contender = await prepare('author-b'), response = { title: 'Test', question: '2+2?', answer: 4 };
    const entered = Promise.withResolvers<void>(), reply = Promise.withResolvers<typeof response>(), send = vi.fn(async () => { entered.resolve(); return reply.promise; });
    const run = () => runEffect(db, req, send, undefined, undefined, authorPricing);
    if (interrupted) {
      await db.query("CREATE FUNCTION stop_effect_publication() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'publication interrupted'; END $$");
      await db.query('CREATE TRIGGER stop_effect_publication BEFORE UPDATE OF state ON effects FOR EACH ROW EXECUTE FUNCTION stop_effect_publication()');
    }
    const first = run(); void first.catch(entered.reject);
    try {
      await entered.promise;
      expect(await usage()).toEqual({ held: 30n, settled: 0n });
      const secondSend = vi.fn(async () => response);
      await expect(runEffect(db, contender, secondSend, undefined, undefined, authorPricing)).rejects.toBeInstanceOf(EffectBudgetExceeded);
      expect(secondSend).not.toHaveBeenCalled();
    } finally { reply.resolve(response); }
    const retained = { held: 20n, settled: 10n }, done = { kind: 'done', result: response };
    if (interrupted) {
      await expect(first).rejects.toThrow('publication interrupted');
      expect((await db.query("SELECT state,result,actual_usd_micros FROM effects WHERE step_key='author'")).rows).toEqual([{ state: 'started', result: response, actual_usd_micros: '10' }]);
      await db.query('DROP TRIGGER stop_effect_publication ON effects');
    } else expect(await first).toEqual(done);
    expect([await usage(), await run(), await run(), send.mock.calls.length]).toEqual([retained, done, done, 1]);
    const solve = vi.fn(async () => ({ answer: 4 }));
    const results = await Promise.all(authorPricing.workStages.followups.map(stepKey => runEffect(db, { ...req, stepKey }, solve, undefined, undefined, { ...authorPricing, workStages: 'claim', actualUsdMicros: () => interrupted ? null : 10 })));
    expect([results, solve.mock.calls.length, await usage()]).toEqual([[0, 1].map(() => ({ kind: 'done', result: { answer: 4 } })), 2, interrupted ? retained : { held: 0n, settled: 30n }]);
  });

  it.each([false, true])('settles only the amount after erasure (receipt compacted: %s)', async compacted => {
    const root = factId(newUlid()), req = { learner, ownerKind: 'session', ownerId: compacted ? root : newUlid(), label: 'priced-test', stepKey: 'send', input: { request: 'private' } } as const;
    const pricing = { route: 'one', limitUsdMicros: 85, reserveUsdMicros: 60, actualUsdMicros: (r: Json) => typeof r === 'number' ? r : null };
    await write((tx, tick) => tx.insert('facts', { learner_id: learner, id: root, type: 'test.original', current_rev: 1, created_tick: tick, changed_tick: tick }));
    expect((await runEffect(db, req, async () => { await erase(root); return 25; }, undefined, undefined, pricing)).kind).toBe('unknown');
    expect([await usage(), (await db.query(`SELECT actual_usd_micros FROM ${compacted ? 'erased_effect_receipts' : 'effects'} WHERE learner_id=$1 AND owner_id=$2`, [learner, req.ownerId])).rows, (await db.query('SELECT result FROM effects WHERE learner_id=$1 AND owner_id=$2', [learner, req.ownerId])).rows]).toEqual([{ held: 0n, settled: 25n }, [{ actual_usd_micros: '25' }], compacted ? [] : [{ result: null }]]);
    if (compacted) await expect(runEffect(db, req, async () => 25, undefined, undefined, pricing)).rejects.toMatchObject({ status: 410 });
    else expect((await runEffect(db, req, async () => 25, undefined, undefined, pricing)).kind).toBe('unknown');
    const next = vi.fn(async () => null);
    await runEffect(db, { ...req, ownerId: newUlid() }, next, undefined, undefined, pricing);
    expect([next.mock.calls.length, await usage()]).toEqual([1, { held: 60n, settled: 25n }]);
  });

  it.each(['erasure', 'failure'])('releases unsent holds and settles late cost after work %s', async terminal => {
    const root = factId(newUlid()), { source: primary, work } = await preparePricedTodo('compare', root);
    const req = { learner, ownerKind: 'derivation', ownerId: primary, stepKey: 'send', label: 'priced-test', input: {} } as const;
    const cache = { ...req, label: 'cached-test' }, other = { ...cache, stepKey: 'other' }, linked = { ...req, payloadWork: work }, authorize = async () => {};
    await recordLocalRead(db, other, async () => 'unrelated result', authorize);
    const cached = Promise.withResolvers<string>(), reply = Promise.withResolvers<number>();
    const send = vi.fn<Parameters<typeof runEffect>[2]>(async (id, checkDispatch) => {
      await recordLocalRead(db, { ...cache, payloadWork: work }, async () => 'mixed result', authorize);
      cached.resolve(id);
      await reply.promise;
      return { saved: await db.tx({ learner }, checkDispatch).then(() => true, () => false) };
    });
    const run = () => runEffect(db, linked, send, undefined, undefined, authorPricing), running = run();
    void running.catch(cached.reject);
    let providerEffectId: string;
    try {
      providerEffectId = await cached.promise;
      expect(await run()).toEqual({ kind: 'unknown', providerEffectId, inFlight: true });
      if (terminal === 'erasure') {
        await erase(root);
        expect((await db.query('SELECT step_key,result FROM effects WHERE learner_id=$1 AND owner_id=$2', [learner, primary])).rows).toEqual([{ step_key: other.stepKey, result: 'unrelated result' }]);
      } else expect(await failWork(db, work)).toBe(true);
      expect(await usage()).toEqual({ held: 10n, settled: 0n });
    } finally { reply.resolve(10); await running; }
    expect(await usage()).toEqual({ held: 0n, settled: 10n });
    if (terminal === 'erasure') expect([await running, await run()]).toEqual([{ kind: 'unknown', providerEffectId }, { kind: 'unknown', providerEffectId }]);
    else { expect(await running).toEqual({ kind: 'done', result: { saved: false } }); await expect(run()).rejects.toThrow('Work payload is no longer active'); }
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(['wait first', 'target first'])('resumes strict range demand with concurrent writes (%s)', async order => {
    await addSlot('grade', true); await addSlot('unknown', true); await addSlot('summary');
    const unknown = { kind: 'unknown', reason: 'grading evidence inconclusive' } as const, grade = { kind: 'value', value: 6 } as const;
    await db.tx({ learner }, tx => publish(tx, 'grade', { kind: 'value', value: 2 }));
    await db.tx({ learner }, tx => publish(tx, 'unknown', unknown));
    await write(async (tx, tick) => {
      await tx.query("UPDATE derivations SET lifecycle = 'stale', invalidated_tick = $2 WHERE learner_id = $1 AND slot_key = 'grade'", [learner, tick]);
      await tx.query("UPDATE slot_state SET current_id = NULL, changed_tick = $2 WHERE learner_id = $1 AND slot_key = 'grade'", [learner, tick]);
    });
    const ref = await request('summary'), snapshot = await gatherRange();
    expect([snapshot.plan.kind, snapshot.waits]).toEqual(['waiting', [{ ref: slot('grade'), changedTick: '3' }]]);
    const wait = (tx: DbTransaction) => registerWorkWait(tx, ref, snapshot.waits), accept = (tx: DbTransaction) => publish(tx, 'grade', grade);
    if (order === 'wait first') await race(wait, () => db.tx({ learner }, accept));
    else await race(accept, () => db.tx({ learner }, wait));
    const restart = { ...ref, generation: '2' }, starts: WorkRef[] = [];
    expect([await relayPending(db, async next => { starts.push(next); }), starts]).toEqual([1, [restart]]);
    expect([(await db.query('SELECT clock::text FROM learners WHERE id = $1', [learner])).rows, (await db.query('SELECT work_id FROM work_waits WHERE learner_id = $1', [learner])).rows, (await gatherRange()).plan]).toEqual([[{ clock: '5' }], [], { kind: 'input', data: [grade, unknown], effects: [] }]);
    expect([await finishWork(db, ref), await finishWork(db, restart), await register(restart, snapshot)]).toEqual([false, true, { kind: 'obsolete' }]);
    await write(async (tx, tick) => expect(await wakeWaitingWork(tx, tick, slot('grade'))).toEqual([]));
    expect(await relayPending(db, async () => {})).toBe(0);
  });

  it.each(['blocked', 'unavailable', 'denied', 'stale'])('reconciles %s on either side of registration', async status => {
    await addSlot('grade', true); await addSlot('before'); await addSlot('after');
    const before = await request('before'), after = await request('after'), snapshot = await gatherRange();
    expect(await register(before, snapshot)).toEqual({ kind: 'waiting' });
    expect((await db.query('SELECT observed_change_tick::text AS tick FROM work_waits WHERE learner_id = $1', [learner])).rows).toEqual([{ tick: '0' }]);
    const expected = (ref: WorkRef) => status === 'stale' ? { kind: 'ready', ref: { ...ref, generation: '2' } } : { kind: status, ref };
    if (status === 'blocked') expect(await failWork(db, await request('grade'), async (tx, tick) => expect(await wakeWaitingWork(tx, tick, slot('grade'))).toEqual([expected(before)]))).toBe(true);
    else await write(async (tx, tick) => { await tx.query("UPDATE slot_state SET last_error = $2, changed_tick = $3 WHERE learner_id = $1 AND slot_type = 'test.grade' AND slot_key = 'grade'", [learner, JSON.stringify({ status }), tick]); expect(await wakeWaitingWork(tx, tick, slot('grade'))).toEqual([expected(before)]); });
    expect([await register(after, snapshot), (await db.query('SELECT DISTINCT state FROM work WHERE learner_id = $1', [learner])).rows, (await db.query('SELECT work_id FROM work_waits WHERE learner_id = $1', [learner])).rows, await relayPending(db, async () => {})]).toEqual([expected(after), [{ state: status === 'stale' ? 'ready' : status }], [], status === 'stale' ? 2 : 0]);
  });

  it('dispatches scheduled and enumerated completion Todos through the same deduped outbox', async () => {
    const source = newTodoSource(), spec: TodoInput = { ...todoDefaults, dedupKey: 'scheduled', goal: 'Prepare review', trigger: { kind: 'scheduled', fireAtMs: 5 }, sourceFactRev: source };
    const eligible = vi.fn(async () => true), emit = (i: TodoInput) => submitTodo(i, eligible), inspect = (id: string) => db.snapshot({ learner }, tx => readTodo(tx, id)), sweep = (now: number) => db.tx({ learner }, tx => checkTodoTriggers(tx, now, eligible));
    const root = (await emit(spec))!;
    expect((await emit(spec))?.id).toBe(root.id);
    const edit = (todo: { id: string; revision: number }, change: Parameters<typeof updateOrCancelTodo>[4]) => write((tx, tick) => updateOrCancelTodo(tx, tick, todo.id, todo.revision, change, 1, eligible));
    expect([await edit(root, { kind: 'update', patch: { trigger: { kind: 'scheduled', fireAtMs: 8 } } }), await edit(root, { kind: 'cancel' })]).toEqual([true, false]);
    const followup = (parent: string, hop: number) => emit({ ...spec, dedupKey: 'followup:' + hop, trigger: { kind: 'event', event: { type: 'on_work_completed', subject: parent } } });
    const next = (await followup(root.id, 1))!;
    expect([await sweep(5), eligible.mock.calls.length]).toEqual([{ advanced: false, nextAt: 8 }, 0]);
    expect(await sweep(8)).toMatchObject({ advanced: true });
    expect((await inspect(next.id))?.state).toBe('pending');
    const dispatched = (await inspect(root.id))!, ref = { learner, workId: root.id, generation: '1' };
    await write(async (tx, tick) => {
      expect([await completeTodo(tx, tick, { ...ref, generation: '2' }, dispatched, source.id), await completeTodo(tx, tick, { ...ref, learner: newUlid() }, dispatched, source.id), await completeTodo(tx, tick, ref, { ...dispatched, learner: newUlid() }, source.id), await completeTodo(tx, tick, ref, dispatched, source.id)]).toEqual([false, false, false, true]);
    });
    expect(await edit(next, { kind: 'update', patch: { expiresAtMs: 60 } })).toBe(true);
    expect(await sweep(8)).toMatchObject({ advanced: true });
    expect(await inspect(next.id)).toMatchObject({ state: 'dispatched', chainId: root.id, hopCount: 1 });
    expect([await sweep(8), (await db.query('SELECT intent_id FROM work_outbox')).rowCount, await db.snapshot({ learner }, newFactWatermark)]).toEqual([expect.objectContaining({ advanced: false }), 2, null]);
    let tail = next;
    for (let hop = 2; hop <= maxTodoHops; hop++) tail = (await followup(tail.id, hop))!;
    expect([tail.hopCount, await followup(tail.id, maxTodoHops + 1)]).toEqual([maxTodoHops, null]);
    expect(await write((tx, tick) => updateOrCancelTodo(tx, tick, tail.id, tail.revision, { kind: 'cancel' }, 8, eligible))).toBe(true);
    expect((await inspect(tail.id))?.state).toBe('cancelled');
  });

  it('isolates and defers routed Todos, fencing a previous dispatch generation', async () => {
    const source = newTodoSource(), route = { deriver: 'scheduled-v1', erasureBasis: [factId(source.id)], settingsFactId: factId(newUlid()) };
    const deferred = { status: 'not_dispatched', reason: 'unavailable', retryAtMs: 10 } as const, decide = vi.fn(async () => deferred);
    const sweep = (now: number, eligible = async () => true) => db.tx({ learner }, tx => checkTodoTriggers(tx, now, eligible, route.deriver));
    const root = (await submitTodo({ ...todoDefaults, dedupKey: 'deferred', sourceFactRev: source, trigger: { kind: 'scheduled', fireAtMs: 5 } }, decide, route))!;
    expect([await db.tx({ learner }, tx => checkTodoTriggers(tx, 5, async () => false)), await db.tx({ learner }, tx => checkTodoTriggers(tx, 5, decide, route.deriver)), await sweep(9), (await db.query('SELECT intent_id FROM work_outbox')).rowCount]).toEqual([{ advanced: false, nextAt: undefined }, { advanced: false, nextAt: 10 }, { advanced: false, nextAt: 10 }, 0]);
    expect(await sweep(10)).toMatchObject({ advanced: true });
    const ref = { learner, workId: root.id, generation: '1' }, firstDelivery = (await db.query<{ intent_id: string }>('SELECT intent_id FROM work_outbox')).rows[0]!;
    expect([await relayPending(db, async () => {}), await acknowledgeStartedWork(db, firstDelivery.intent_id), await acknowledgeStartedWork(db, firstDelivery.intent_id, route)]).toEqual([0, null, ref]);
    await write(async (tx, tick) => {
      const dispatched = (await readTodo(tx, root.id))!;
      expect([await deferDispatchedTodo(tx, ref, dispatched, { ...deferred, retryAtMs: 20 }, 11), await completeTodo(tx, tick, ref, dispatched, source.id)]).toEqual([true, false]);
    });
    expect(await sweep(20)).toMatchObject({ advanced: true });
    expect((await db.query('SELECT generation::text FROM work_outbox ORDER BY generation')).rows).toEqual([{ generation: '1' }, { generation: '2' }]);
    const retry = (await db.query<{ intent_id: string }>('SELECT intent_id FROM work_outbox WHERE generation=2')).rows[0]!;
    await erase(factId(source.id));
    expect([await db.snapshot({ learner }, tx => readTodo(tx, root.id)), await acknowledgeStartedWork(db, retry.intent_id, route)]).toEqual([expect.objectContaining({ state: 'cancelled' }), null]);
  });

  it('keeps v6 SQL on the same work row, prioritizes admitted todos, and fences handoffs/cancellations', async () => {
    const id = newUlid(), spec = { ...todoDefaults, dedupKey: 'legacy', sourceFactRev: newTodoSource() };
    await write(async (tx, tick) => {
      await tx.insert('working_todos', { learner_id: learner, todo_id: id, dedup_key: spec.dedupKey, spec: JSON.stringify(spec), state: 'pending', chain_id: id, hop_count: 0, registered_tick: tick });
      await tx.query("UPDATE working_todos SET state='dispatched',revision=revision+1 WHERE todo_id=$1 AND revision=1", [id]);
      expect((await tx.query("SELECT FROM work WHERE learner_id=$1 AND slot_key=$2 AND state='ready' AND requested_tick=$3 AND deriver=$4", [learner, id, tick, spec.workerProfile])).rowCount).toBe(1);
    });
    const ref = await acknowledgeStartedWork(db, (await db.query<{ intent_id: string }>('SELECT intent_id FROM work_outbox')).rows[0]!.intent_id);
    expect(ref).toBeTruthy();
    await write(tx => tx.query("UPDATE work SET state='blocked' WHERE learner_id=$1 AND id=$2 AND generation=$3", [learner, ref!.workId, ref!.generation]));
    expect([(await db.query('SELECT state,revision FROM working_todos WHERE todo_id=$1', [id])).rows, (await db.query("SELECT relkind FROM pg_class WHERE oid='working_todos'::regclass")).rows]).toEqual([[{ state: 'failed', revision: 3 }], [{ relkind: 'v' }]]);

    const source = newTodoSource(), emit = (dedupKey: string, priority: 0 | 1, budgetCap: number) => submitTodo({ ...todoDefaults, dedupKey, priority, budgetCap, sourceFactRev: source }, async s => s.budgetCap === 0);
    const maintenance = (await emit('warm', 1, 0))!, foreground = (await emit('hot', 0, 0))!;
    expect((await emit('over-budget', 1, 5))?.state).toBe('cancelled');
    const starts: string[] = [];
    await relayPending(db, async (r, intent) => { expect(await acknowledgeStartedWork(db, intent)).toEqual(r); starts.push(r.workId); });
    expect(starts).toEqual([foreground.id, maintenance.id]);
    expect(await write((tx, tick) => updateOrCancelTodo(tx, tick, foreground.id, foreground.revision, { kind: 'cancel' }, 2, async () => true))).toBe(true);
    expect([await write((tx, tick) => completeTodo(tx, tick, { learner, workId: foreground.id, generation: '1' }, foreground, source.id)), await relayPending(db, async () => {})]).toEqual([false, 0]);
  });

  it('registers transactionally, retries handoffs, fences competing completions, and settles fact-scoped reservations', async () => {
    await db.tx({ learner }, tx => tx.insert('slot_state', { learner_id: learner, slot_type: 'slot', slot_key: 'private body', scope_keys: '{}' }));
    const req = { slotType: 'slot', slotKey: 'private body', deriver: 'derive' }, reg = () => write((tx, tick) => requestWork(tx, tick, req));
    await expect(write(async (tx, tick) => { await requestWork(tx, tick, req); throw new Error('rollback'); })).rejects.toThrow('rollback');
    const start = vi.fn(async () => {});
    expect(await relayPending(db, start)).toBe(0);
    const old = await reg();
    start.mockRejectedValueOnce(new Error('start acknowledgement lost'));
    await expect(relayPending(db, start)).rejects.toThrow();
    expect([await relayPending(db, start), start.mock.calls[0]]).toEqual([1, start.mock.calls[1]]);
    const current = await reg(), accept = vi.fn(async () => {});
    expect(await finishWork(db, old, accept)).toBe(false);
    await expect(relayPending(db, async (_r, executionRef) => {
      expect(await acknowledgeStartedWork(db, executionRef)).toEqual(current);
      expect((await Promise.all([finishWork(db, current, accept), finishWork(db, current, accept)])).sort()).toEqual([false, true]);
      throw new Error('response lost after Activity');
    })).rejects.toMatchObject({ errors: [{ message: 'response lost after Activity' }] });
    expect([await relayPending(db, start), accept.mock.calls.length]).toEqual([0, 1]);

    const id = factId(newUlid());
    await write(async (tx, tick) => {
      await tx.insert('facts', { learner_id: learner, id, type: 'test.answer', current_rev: 1, created_tick: tick, changed_tick: tick });
      await tx.insert('fact_revs', { learner_id: learner, fact_id: id, rev: 1, data: '{}', kind: 'value', purpose: ['storage'], sticky: false, author: 'learner', command_id: 'fixture', tick });
    });
    const { manifest } = await gatherSnapshot(db, { learner, purpose: 'storage' }, async ({ read }) => { await read.fact(id, { mode: 'following' }); return { kind: 'input', data: null, effects: [] }; });
    const eReq = { learner, ownerKind: 'session' as const, ownerId: id, stepKey: 'grade', label: 'model', input: {} };
    const send = vi.fn(async () => { await write((tx, tick) => tx.insert('erasure_requests', { learner_id: learner, request_id: 'fixture', root_id: 'unrelated', expected_rev: 1, generation: tick })); return 'scored'; });
    expect(await runEffect(db, eReq, send, undefined, { manifest })).toEqual({ kind: 'done', result: 'scored' });
    await db.query('UPDATE facts SET access_epoch=access_epoch+1 WHERE learner_id=$1 AND id=$2', [learner, id]);
    await expect(runEffect(db, eReq, send)).rejects.toThrow('Effect inputs no longer authorized');
    await expect(db.query("UPDATE effects SET result='42' WHERE learner_id=$1 AND owner_id=$2", [learner, id])).rejects.toMatchObject({ code: '55000' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('erases transitive non-session derivations, shadows, slots and waits, and fixes effect dispatch/expiry', async () => {
    const root = factId(newUlid()), root2 = factId(newUlid()), [d1, d2, d3] = [newUlid(), newUlid(), newUlid()];
    await addSlot('s1'); await addSlot('s2');
    await write(async (tx, tick) => {
      const drv = (id: string, slot_key: string, inputs: unknown[], is_shadow = false) => ({ id, learner_id: learner, slot_type: 'test.grade', slot_key, deriver: 'derive', lifecycle: 'effective', freshness: 'current', gather_tick: tick, effective_tick: tick, scope_keys: '{}', value: '{"s":1}', is_shadow, manifest: JSON.stringify({ version: 1, learner, purpose: 'study', gatherTick: tick, inputs }) });
      await tx.insert('facts', [root, root2].map(id => ({ learner_id: learner, id, type: 'test.original', current_rev: 1, created_tick: tick, changed_tick: tick })));
      await tx.insert('derivations', [drv(d1!, 's1', [{ kind: 'fact', id: root, rev: 1, accessEpoch: '0', mode: 'following' }]), drv(d2!, 's2', [{ kind: 'slot', slotType: 'test.grade', slotKey: 's1', derivationId: d1, mode: 'following' }]), drv(d3!, 's2', [{ kind: 'range', slotType: 'test.grade', scope: {}, watermark: tick, members: [{ slotKey: 's2', derivationId: d2 }] }], true)]);
      await tx.query("UPDATE slot_state SET current_id=CASE slot_key WHEN 's1' THEN $2 ELSE $3 END WHERE learner_id=$1 AND slot_key IN ('s1','s2')", [learner, d1, d2]);
    });
    const wRef = await request('s2'), maint = { learner, ownerKind: 'session' as const, ownerId: newUlid(), stepKey: 'm1', label: 'knowledge-maintenance-v1', input: {} };
    await db.tx({ learner }, tx => registerWorkWait(tx, wRef, [{ ref: slot('s1'), changedTick: '1' as Tick }]));
    await runEffect(db, maint, async () => ({ rationale: 'private', keep: 1 })); await erase(root);
    expect([(await db.query('SELECT value,error,lifecycle,invalidated_tick IS NOT NULL AS inv FROM derivations WHERE learner_id=$1', [learner])).rows, (await db.query("SELECT current_id FROM slot_state WHERE learner_id=$1 AND slot_key IN ('s1','s2')", [learner])).rows, (await db.query('SELECT state FROM work WHERE id=$1', [wRef.workId])).rows[0], (await db.query('SELECT 1 FROM work_waits WHERE work_id=$1', [wRef.workId])).rowCount]).toEqual([Array(3).fill({ value: null, error: null, lifecycle: 'stale', inv: true }), [{ current_id: null }, { current_id: null }], { state: 'cancelled' }, 0]);
    await db.tx({ learner }, tx => expireResearchAnalysis(tx, Date.now(), 0));
    expect((await db.query("SELECT result FROM effects WHERE owner_id=$1 AND label='knowledge-maintenance-v1'", [maint.ownerId])).rows).toEqual([{ result: { keep: 1 } }]);
    const pricing = { route: 'one', limitUsdMicros: 100, reserveUsdMicros: 40, actualUsdMicros: () => { throw new Error('parse'); } };
    await expect(runEffect(db, { learner, ownerKind: 'session', ownerId: newUlid(), stepKey: 'pre', label: 'priced', input: {} }, async (_id, check) => { await erase(root2); await db.tx({ learner }, check); return 1; }, undefined, undefined, pricing)).rejects.toMatchObject({ status: 409 });
    expect([await usage(), await runEffect(db, { learner, ownerKind: 'session', ownerId: newUlid(), stepKey: 'ok', label: 'priced', input: {} }, async () => ({ ok: true }), undefined, undefined, pricing), await usage()]).toEqual([{ held: 0n, settled: 0n }, { kind: 'done', result: { ok: true } }, { held: 40n, settled: 0n }]);
  });
});

it.skipIf(!testDatabaseUrl).each(['valid', 'erased', 'revoked'])('backfills %s v13 correction Work without reissuing it', authority =>
  withLearnerDatabase(learner, async db => {
    const [settings, original, source, correction, grant, paper, execution, ordinary] = Array.from({ length: 8 }, newUlid) as [string, string, string, string, string, string, string, string];
    const spec = { goal: 'Review', workerProfile: 'deterministic_compute', trigger: { kind: 'scheduled', fireAtMs: 10 }, sourceFactRev: { id: correction, revision: 1, accessEpoch: '0' }, refs: [original, grant, paper].map(id => ({ id, revision: 1, accessEpoch: '0' })), autonomyTier: 1, budgetCap: 0, settingsRevision: 1, expiresAtMs: 50 };
    const schemaTransaction: Db['schemaTransaction'] = run => db.schemaTransaction(tx => run({
      async query<Row>(...args: Parameters<Db['query']>) {
        const result = await tx.query<Row>(...args);
        if (args[0] !== 'INSERT INTO kernel_schema_migrations (version) VALUES ($1)' || args[1]?.[0] !== 13) return result;
        const sc = migrationInsertScope(tx, learner), purpose = ['storage', 'teaching', 'background-research'];
        const seedFacts = [[original, 'content.asset'], [grant, 'activity.workbookAttempt'], [paper, 'activity.workbookPaper'], [settings, 'companion.researchSettings'], [correction, 'activity.workbookCorrection']] as const;
        await sc.insert('facts', seedFacts.map(([id, type]) => ({ learner_id: learner, id, type, current_rev: 1, created_tick: 1, changed_tick: 1, purpose })));
        await sc.insert('fact_revs', seedFacts.map(([id]) => ({ learner_id: learner, fact_id: id, rev: 1, purpose, sticky: false, kind: 'value', author: 'learner', command_id: id, tick: 1, data: JSON.stringify(id === original ? { basis: [{ id: source, rev: 1 }] } : id === settings ? { enabled: true } : {}) })));
        await sc.insert('slot_state', [[settings, 'companion.researchWake'], [correction, 'working.todo'], [ordinary, 'working.todo']].map(([key, type]) => ({ learner_id: learner, slot_type: type!, slot_key: key!, scope_keys: '{}' })));
        await sc.insert('work', { learner_id: learner, id: settings, slot_type: 'companion.researchWake', slot_key: settings, deriver: 'studio/research-wake-v1', state: 'satisfied', execution_ref: null });
        for (const [id, state, executionRef, key] of [[correction, 'ready', execution, `correction-retest:${correction}:1`], [ordinary, 'pending', null, `review-attempt:${correction}:1:0`]] as const) {
          await sc.insert('work', { learner_id: learner, id, slot_type: 'working.todo', slot_key: id, deriver: 'deterministic_compute', state, execution_ref: executionRef, family: 'todo', spec: JSON.stringify({ ...spec, dedupKey: key }), chain_id: id, hop_count: 0, registered_tick: 1 });
        }
        await sc.insert('work_outbox', { learner_id: learner, intent_id: execution, work_id: correction, generation: 1, state: 'pending' });
        if (authority === 'erased') await sc.insert('tombstones', { learner_id: learner, id: source, kind: 'fact', generation: 1 });
        if (authority === 'revoked') await tx.query('UPDATE facts SET access_epoch=1 WHERE learner_id=$1 AND id=$2', [learner, grant]);
        return result;
      },
    }));
    await applyKernelSchema({ ...db, schemaTransaction });
    const valid = authority === 'valid';
    expect(await db.snapshot({ learner }, tx => readTodo(tx, correction))).toMatchObject({ id: correction, spec, state: valid ? 'dispatched' : 'cancelled', revision: valid ? 1 : 2, route: 'studio/correction-retest-v1' });
    expect(await db.snapshot({ learner }, tx => readTodo(tx, ordinary))).toMatchObject({ state: 'pending', route: null });
    expect(await relayPending(db, async (_ref, id) => { expect(id).toBe(execution); })).toBe(valid ? 1 : 0);
  }, { initialize: legacyWorkSchema }));

it.skipIf(!testDatabaseUrl)('rolls back a failed migration and serializes concurrent migration of legacy work', () =>
  withLearnerDatabase(learner, async db => {
    await db.tx({ learner }, async tx => {
      await tx.insert('slot_state', [{ learner_id: learner, slot_type: 'slot', slot_key: 'a', pending: 'running', scope_keys: '{}' }, { learner_id: learner, slot_type: 'slot', slot_key: 'b', pending: 'waiting', scope_keys: '{}' }]);
      await tx.insert('work', [{ learner_id: learner, id: 'a', slot_type: 'slot', slot_key: 'a', deriver: 'derive', state: 'running', gather: '{}', token: 'old' }, { learner_id: learner, id: 'b', slot_type: 'slot', slot_key: 'b', deriver: 'derive', state: 'waiting', gather: null, token: null }]);
      await tx.insert('work_waits', { learner_id: learner, work_id: 'b', slot_type: 'slot', slot_key: 'a', observed_change_tick: 7 });
    });
    await db.query('CREATE TABLE work_outbox (blocker int)');
    await expect(applyKernelSchema(db)).rejects.toThrow();
    expect((await db.query('SELECT token FROM work ORDER BY id')).rows).toEqual([{ token: 'old' }, { token: null }]);
    await db.query('DROP TABLE work_outbox');
    await Promise.all([applyKernelSchema(db), applyKernelSchema(db), applyKernelSchema(db)]);
    expect([(await db.query('SELECT version FROM kernel_schema_migrations ORDER BY version')).rows, (await db.query('SELECT id, state, gather FROM work ORDER BY id')).rows, (await db.query('SELECT observed_change_tick::text FROM work_waits')).rows, (await db.query('SELECT work_id, generation::text, state FROM work_outbox')).rows]).toEqual([Array.from({ length: 23 }, (_, i) => ({ version: i + 1 })), [{ id: 'a', state: 'ready', gather: null }, { id: 'b', state: 'waiting', gather: null }], [{ observed_change_tick: '7' }], [{ work_id: 'a', generation: '1', state: 'pending' }]]);
    expect([await cancelWork(db, { learner, workId: 'b', generation: '1' }), (await db.query('SELECT work_id FROM work_waits')).rows, (await db.query("SELECT pending FROM slot_state WHERE slot_key = 'b'")).rows]).toEqual([true, [], [{ pending: 'none' }]]);
    const store = await workerStorage(db);
    await db.query('INSERT INTO kernel_schema_migrations (version) VALUES (24)');
    expect(await workerStorage(db)).toBe(store);
    await db.query('UPDATE kernel_runtime_identity SET minimum_worker_schema = 24');
    await expect(workerStorage(db)).rejects.toThrow('incompatible');
  }, { initialize: legacyWorkSchema }));

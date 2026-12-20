import { testDatabaseUrl, withLearnerDatabase } from '../../test/learner-database.ts';
import { aroundEach, describe, expect, it, vi } from 'vitest';
import {
  effectBudgetUsage, EffectBudgetExceeded, EffectIdentityMismatch, expireResearchAnalysis,
  hasUnsettledSessionEffect, retireExpiredEffects,
} from './effects.ts';
import type { Db, DbTransaction } from '../db/types.ts';
import { factId, learnerId, type Tick } from '../declarations/ids.ts';
import type { Json } from '../declarations/types.ts'; import { gatherSnapshot } from '../derivations/gather.ts';
import { ensureErasureFence } from '../lifecycle.ts';
import { applyKernelSchema, kernelSchemaStatements, workerStorage } from '../schema.ts';
import { ensureSlotStateRow, resumeBlockedWork } from './demand.ts';
import { newUlid, ulidTimePrefix } from './identity.ts';
import { emitTodo } from './todos.ts';
import { listSessionEffectSteps } from './work-queries.ts';
import { acknowledgeStartedWork, blockRoutedWork, cancelWork, finishWork, relayPending, requestWork, runEffect } from './index.ts';

const learner = learnerId('01KFS4AAA00000000000000000');
const legacyWorkSchema = async (db: Db) => { for (const s of kernelSchemaStatements) await db.query(s); };

describe.skipIf(!testDatabaseUrl)('Durable work in PostgreSQL', () => {
  let db: Db;
  aroundEach(run => withLearnerDatabase(learner, async database => {
    db = database; await applyKernelSchema(db); await run();
  }, { initialize: legacyWorkSchema }));
  const write = <T>(run: (tx: DbTransaction, tick: Tick) => Promise<T>) =>
    db.tx({ learner }, tx => tx.withLearnerWrite(tick => run(tx, tick)));
  const usage = () => db.snapshot({ learner }, effectBudgetUsage);

  it('MAN-675 retires only expired, fenced reservations and keeps the unknown billing identity', async () => {
    const other = learnerId(newUlid()); await db.query('INSERT INTO learners (id) VALUES ($1)', [other]);
    const ownerId = newUlid();
    const slot = { slotType: 'activity.teachingFeedback', slotKey: newUlid(), deriver: 'teach' };
    const nowMs = Date.UTC(2025, 0, 2);
    const { ref, todoId } = await write(async (tx, tick) => {
      await ensureSlotStateRow(tx, tick, slot.slotType, slot.slotKey);
      const todo = await emitTodo(tx, tick, { dedupKey: 'extract', trigger: { kind: 'immediate' },
        workerProfile: 'personalized_extractor', goal: 'extract', refs: [], sourceFactRev: { id: newUlid(), revision: 1, accessEpoch: '0' },
        autonomyTier: 1, budgetCap: 1, settingsRevision: 1, expiresAtMs: nowMs + 1000 }, nowMs, async () => true);
      return { ref: await requestWork(tx, tick, slot), todoId: todo!.id };
    });
    const req = { learner, ownerKind: 'session', ownerId, stepKey: 'old', label: 'test', input: {} } as const;
    const atAge = (ms: number) => ulidTimePrefix(nowMs - ms) + newUlid().slice(10);
    const ancient = () => atAge(86_400_001); const provider = ancient();
    const collect = () => db.tx({ learner }, tx => retireExpiredEffects(tx, nowMs));
    for (const who of [learner, other]) {
      await db.tx({ learner: who }, tx => tx.withLearnerWrite(tick => tx.insert('effects', [
        { step_key: 'old', provider_effect_id: provider },
        { step_key: 'fresh', provider_effect_id: atAge(86_400_000) },
        { step_key: 'reply', provider_effect_id: ancient(), result: '{}' },
        { step_key: 'active', provider_effect_id: ancient(), payload_work_id: who === learner ? ref.workId : null },
        { step_key: 'slot', provider_effect_id: ancient(), owner_id: slot.slotKey },
        { step_key: 'todo', provider_effect_id: ancient(), owner_id: todoId, owner_kind: 'derivation' },
        { step_key: 'work', provider_effect_id: ancient(), owner_id: ref.workId },
      ].map(row => ({ learner_id: who, owner_id: ownerId, owner_kind: 'session', label: req.label,
        started_tick: tick, input_digest: 'old', state: 'started', reserved_usd_micros: 10, budget_route: 'test',
        result: null, payload_work_id: null, ...row })))));
      if (who === learner) expect(await collect()).toBe(0);
      await db.tx({ learner: who }, tx => tx.withLearnerWrite(generation => tx.insert('erasure_requests', {
        learner_id: who, request_id: 'expired', root_id: 'other', expected_rev: 1, generation,
      })));
    }
    await db.tx({ learner }, tx => expireResearchAnalysis(tx, nowMs, 1)); expect(await collect()).toBe(0);
    expect(await usage()).toEqual({ held: 70n, settled: 0n }); const send = vi.fn(async () => 'unexpected');
    expect(await runEffect(db, req, send)).toEqual({ kind: 'unknown', providerEffectId: provider });
    expect(send).not.toHaveBeenCalled();
    const steps = async (who: string) => (await db.query<{ step_key: string }>(
      'SELECT step_key FROM effects WHERE learner_id=$1 ORDER BY step_key', [who])).rows.map(row => row.step_key);
    const kept = ['active', 'fresh', 'reply', 'slot', 'todo', 'work'];
    expect(await steps(learner)).toEqual(kept); expect(await steps(other)).toEqual([...kept, 'old'].sort());
    expect(await db.tx({ learner: other }, tx => retireExpiredEffects(tx, nowMs))).toBe(5);
    expect(await steps(other)).toEqual(['fresh', 'reply']); expect(await steps(learner)).toEqual(kept);
  });

  it('PRD §9.5 serializes priced effects, charges once and holds unknown amounts across changed limits', async () => {
    const req = { learner, ownerKind: 'session', ownerId: newUlid(), label: 'test-scout', input: { route: 'one' } } as const;
    const pricing = { route: 'one', limitUsdMicros: 100, reserveUsdMicros: 60,
      actualUsdMicros: (r: Json) => (typeof r === 'number' ? r : null) };
    const sending = Promise.withResolvers<void>(), reply = Promise.withResolvers<Json>();
    const invoke = vi.fn(async () => { sending.resolve(); return reply.promise; });
    const first = { ...req, stepKey: 'known' },
      second = { ...req, stepKey: 'unreported' };
    const running = runEffect(db, first, invoke, undefined, undefined, pricing); void running.catch(sending.reject);
    try {
      await sending.promise; expect(await usage()).toEqual({ held: 60n, settled: 0n });
      await expect(runEffect(db, second, invoke, undefined, undefined, pricing)).rejects.toBeInstanceOf(EffectBudgetExceeded);
      expect(await runEffect(db, first, invoke, undefined, undefined, pricing)).toMatchObject({ kind: 'unknown', inFlight: true });
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      reply.resolve(30); await running;
    }
    expect([await usage(), await runEffect(db, first, invoke, undefined, undefined, pricing)]).toEqual([
      { held: 0n, settled: 30n }, { kind: 'done', result: 30 },
    ]);
    await expect(runEffect(db, { ...first, input: { route: 'two' } }, invoke, undefined, undefined, pricing))
      .rejects.toBeInstanceOf(EffectIdentityMismatch);

    const unreported = vi.fn(async () => ({ decision: 'no_action' }));
    await runEffect(db, second, unreported, undefined, undefined, pricing);
    await runEffect(db, second, unreported, undefined, undefined, pricing);
    expect([unreported.mock.calls.length, await usage()]).toEqual([1, { held: 60n, settled: 30n }]);

    const lost = { ...req, stepKey: 'lost' }, noReply = vi.fn(async () => { throw new Error('connection lost'); });
    const increased = { ...pricing, limitUsdMicros: 150 };
    const unknown = await runEffect(db, lost, noReply, undefined, undefined, increased);
    expect([unknown.kind, await runEffect(db, lost, noReply, undefined, undefined, increased),
      noReply.mock.calls.length, await usage()]).toEqual(['unknown', unknown, 1, { held: 120n, settled: 30n }]);

    const dispatch = vi.fn(async () => null), remaining = { ...pricing, limitUsdMicros: 210 };
    const attempts = await Promise.allSettled(
      ['parallel-a', 'parallel-b'].map(stepKey => runEffect(db, { ...req, stepKey }, dispatch, undefined, undefined, remaining)));
    expect(attempts.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(attempts).toContainEqual({ status: 'rejected', reason: expect.any(EffectBudgetExceeded) });
    expect([dispatch.mock.calls.length, await usage()]).toEqual([1, { held: 180n, settled: 30n }]);
  });

  it('registers transactionally, retries handoffs, fences competing completions, and settles fact-scoped reservations', async () => {
    await db.tx({ learner }, tx =>
      tx.insert('slot_state', { learner_id: learner, slot_type: 'slot', slot_key: 'private body', scope_keys: '{}' }),
    );
    const req = { slotType: 'slot', slotKey: 'private body', deriver: 'derive' },
      reg = () => write((tx, tick) => requestWork(tx, tick, req));
    await expect(write(async (tx, tick) => { await requestWork(tx, tick, req); throw new Error('rollback'); }))
      .rejects.toThrow('rollback'); const start = vi.fn(async () => {});
    expect(await relayPending(db, start)).toBe(0); const old = await reg();
    start.mockRejectedValueOnce(new Error('start acknowledgement lost'));
    await expect(relayPending(db, start)).rejects.toThrow();
    expect([await relayPending(db, start), start.mock.calls[0]]).toEqual([1, start.mock.calls[1]]);
    const current = await reg(),
      accept = vi.fn(async () => {});
    expect(await finishWork(db, old, accept)).toBe(false);
    await expect(
      relayPending(db, async (_r, executionRef) => {
        expect(await acknowledgeStartedWork(db, executionRef)).toEqual(current);
        expect((await Promise.all([finishWork(db, current, accept), finishWork(db, current, accept)])).sort()).toEqual([false, true]);
        throw new Error('response lost after Activity');
      }),
    ).rejects.toMatchObject({ errors: [{ message: 'response lost after Activity' }] });
    expect([await relayPending(db, start), accept.mock.calls.length]).toEqual([0, 1]);

    const routed = await write((tx, tick) => requestWork(tx, tick, req, 'routed_pending'));
    const lane = { deriver: req.deriver };
    await relayPending(db, async (_, intent) => {
      expect(await acknowledgeStartedWork(db, intent, lane)).toEqual(routed);
      const original = { ...routed, executionRef: intent };
      await blockRoutedWork(db, original, 'pending_check', 'retry');
      expect(await db.tx({ learner }, tx => resumeBlockedWork(tx, original, 'pending_check'))).toBe(true);
      expect(await blockRoutedWork(db, original, 'pending_check', 'late failure')).toBe(false);
      expect(await acknowledgeStartedWork(db, intent, lane)).toBeNull();
    }, lane);
    expect(await relayPending(db, async ref => { expect(ref).toEqual(routed); }, lane)).toBe(1);

    const id = factId(newUlid());
    await write(async (tx, tick) => {
      await tx.insert('facts', { learner_id: learner, id, type: 'test.answer', current_rev: 1, created_tick: tick, changed_tick: tick });
      await tx.insert('fact_revs', { learner_id: learner, fact_id: id, rev: 1, data: '{}',
        kind: 'value', purpose: ['storage'], sticky: false, author: 'learner', command_id: 'fixture', tick });
    });
    const { manifest } = await gatherSnapshot(db, { learner, purpose: 'storage' }, async ({ read }) => {
      await read.fact(id, { mode: 'following' });
      return { kind: 'input', data: null, effects: [] };
    });
    const eReq = { learner, ownerKind: 'session' as const, ownerId: id, stepKey: 'grade', label: 'model', input: {} };
    const pending = () => db.snapshot({ learner }, tx => hasUnsettledSessionEffect(tx, id, eReq.label));
    const interrupt = (unsent: boolean) => runEffect(db, { ...eReq, stepKey: 'probe', cancelUnsent: () => unsent }, async (_, check) => {
      await db.tx({ learner }, check); throw Error('interrupted');
    });
    await expect(interrupt(true)).rejects.toThrow('interrupted'); expect(await pending()).toBe(false);
    expect((await interrupt(false)).kind).toBe('unknown'); expect(await pending()).toBe(true);
    const send = vi.fn(async () => {
      await write((tx, tick) => tx.insert('erasure_requests', {
        learner_id: learner, request_id: 'fixture', root_id: 'unrelated', expected_rev: 1, generation: tick,
      }));
      return 'scored';
    });
    expect(await runEffect(db, eReq, send, undefined, { manifest })).toEqual({ kind: 'done', result: 'scored' });
    await db.query('UPDATE facts SET access_epoch=access_epoch+1 WHERE learner_id=$1 AND id=$2', [learner, id]);
    await expect(runEffect(db, eReq, send)).rejects.toThrow('Effect inputs no longer authorized');
    await expect(db.query("UPDATE effects SET result='42' WHERE learner_id=$1 AND owner_id=$2", [learner, id]))
      .rejects.toMatchObject({ code: '55000' });
    expect(send).toHaveBeenCalledTimes(1);

    await Promise.all([ensureErasureFence(db), ensureErasureFence(db)]);
    const wb = factId(newUlid());
    await write(async (tx, tick) => {
      await tx.insert('facts', { learner_id: learner, id: wb, type: 'test.answer',
        current_rev: 1, created_tick: tick, changed_tick: tick });
      await tx.insert('fact_revs', { learner_id: learner, fact_id: wb, rev: 1, data: '{}', kind: 'value',
        purpose: ['storage'], sticky: false, author: 'learner', command_id: 'fixture', tick });
    });
    const { manifest: wbM } = await gatherSnapshot(db, { learner, purpose: 'storage' }, async ({ read }) => (
      await read.fact(wb, { mode: 'following' }), { kind: 'input', data: null, effects: [] }
    ));
    const base = { learner, ownerKind: 'session' as const, ownerId: wb, label: 'wb', input: { provider: 'http://m' } };
    const bump = () =>
      db.query('UPDATE facts SET access_epoch=access_epoch+1 WHERE learner_id=$1 AND id=$2', [learner, wb]);
    const stale = Object.assign(new Error('stale'), { status: 409, responseCode: 'basis_stale' });
    const guard = (exp: string, err: unknown = stale) => async () => {
      const cur = await db.query<{ e: string }>('SELECT access_epoch::text AS e FROM facts WHERE id=$1', [wb]);
      if (cur.rows[0]!.e !== exp) throw err;
    };
    const at = (e: string) => ({ manifest: { ...wbM, inputs: [{ ...wbM.inputs[0]!, accessEpoch: e as Tick }] } });
    await expect(runEffect(db, { ...base, stepKey: 'r:0' }, async () => (await bump(), 'SECRET_BODY'), guard('0'),
      { manifest: wbM })).rejects.toBe(stale);
    await expect(runEffect(db, { ...base, stepKey: 'r:drop' },
      async () => (await bump(), Promise.reject(new Error('x'))), guard('1'), at('1'))).rejects.toBe(stale);
    await expect(runEffect(db, { ...base, stepKey: 'r:unsent', cancelUnsent: () => true }, async (_, check) => (
      await bump(), await db.tx({ learner }, check), 'never'
    ), undefined, at('2'))).rejects.toMatchObject({ code: 'auth_barrier_stale' });
    await write((tx, tick) => tx.insert('effects', ([
      ['r:bad', 'started', null], ['r:txt', 'done', 'not-json'],
      ['r:oops', 'done', '{"rejectedHttpStatus":"oops"}'], ['r:503', 'done', '{"rejectedHttpStatus":503}'],
    ] as const).map(([step_key, state, raw]) => ({ learner_id: learner, owner_kind: 'session', owner_id: wb,
      label: 'wb', input_digest: 'x', provider_effect_id: newUlid(), started_tick: tick, step_key, state,
      input_basis: JSON.stringify(at('3')), result: raw && JSON.stringify(raw), ended_tick: raw && tick }))));
    for (const [stepKey, status, ep] of [['r:nan', Number.NaN, '3'], ['r:oob', 999, '4']] as const) {
      const err = Object.assign(new Error('bad'), { code: '55000', responseCode: 'bad_status', status });
      await expect(runEffect(db, { ...base, stepKey }, async () => (await bump(), 'x'),
        guard(ep, err), at(ep))).rejects.toBe(err);
    }
    const byKey = Object.fromEntries((await db.snapshot({ learner },
      tx => listSessionEffectSteps(tx, wb, 'wb', 'r:'))).map(s => [s.stepKey, s]));
    expect([byKey['r:0'], byKey['r:drop'], byKey['r:unsent'], byKey['r:503']?.closed]).toMatchObject([
      { result: null, closed: { digest: null, rejection: { code: 'basis_stale', status: 409 } } },
      { result: null, closed: null }, undefined, null,
    ]);
    expect([byKey['r:txt']?.closed?.digest, byKey['r:oops']?.closed?.digest, byKey['r:nan']?.closed?.rejection,
      byKey['r:oob']?.closed?.rejection]).toEqual([expect.any(String), expect.any(String),
      { code: 'bad_status' }, { code: 'bad_status' }]);
    expect(JSON.stringify((await db.query('SELECT result FROM effects WHERE owner_id=$1', [wb])).rows))
      .not.toContain('SECRET_BODY');
    for (const [k, body] of [['r:0', { leak: true }], ...[
      { code: '中文' }, { code: 'a'.repeat(65) }, { code: 'ok', status: 409.5 },
      { code: 'ok', status: 99 }, { code: 'ok', status: 600 }, { code: 'ok', status: '409' },
    ].map(b => ['r:bad', { rejected: true, returned: true, ...b }] as const)] as const) {
      await expect(write((tx, tick) => tx.query(
        "UPDATE effects SET state='unknown', result=$2::jsonb, ended_tick=$3 WHERE learner_id=$1 AND step_key=$4",
        [learner, JSON.stringify(body), tick, k],
      ))).rejects.toMatchObject({ code: '55000' });
    }
  });
});

it.skipIf(!testDatabaseUrl)('rolls back a failed migration and serializes concurrent migration of legacy work', () =>
  withLearnerDatabase(learner, async db => {
      await db.tx({ learner }, async tx => {
        const legacy = [{ id: 'a', state: 'running', gather: '{}', token: 'old' },
          { id: 'b', state: 'waiting', gather: null, token: null }];
        const slot = (id: string) => ({ learner_id: learner, slot_type: 'slot', slot_key: id });
        await tx.insert('slot_state', legacy.map(({ id, state }) => ({ ...slot(id), pending: state, scope_keys: '{}' })));
        await tx.insert('work', legacy.map(row => ({ ...slot(row.id), deriver: 'derive', ...row })));
        await tx.insert('work_waits', { learner_id: learner, work_id: 'b', slot_type: 'slot', slot_key: 'a', observed_change_tick: 7 });
      });
      await db.query('CREATE TABLE work_outbox (blocker int)'); await expect(applyKernelSchema(db)).rejects.toThrow();
      expect((await db.query('SELECT token FROM work ORDER BY id')).rows).toEqual([{ token: 'old' }, { token: null }]);
      await db.query('DROP TABLE work_outbox');
      await Promise.all([applyKernelSchema(db), applyKernelSchema(db), applyKernelSchema(db)]);
      expect([
        (await db.query('SELECT version FROM kernel_schema_migrations ORDER BY version')).rows,
        (await db.query('SELECT id, state, gather FROM work ORDER BY id')).rows,
        (await db.query('SELECT observed_change_tick::text FROM work_waits')).rows,
        (await db.query('SELECT work_id, generation::text, state FROM work_outbox')).rows,
      ]).toEqual([Array.from({ length: 26 }, (_, i) => ({ version: i + 1 })),
        [{ id: 'a', state: 'ready', gather: null }, { id: 'b', state: 'waiting', gather: null }],
        [{ observed_change_tick: '7' }], [{ work_id: 'a', generation: '1', state: 'pending' }]]);
      expect([
        await cancelWork(db, { learner, workId: 'b', generation: '1' }),
        (await db.query('SELECT work_id FROM work_waits')).rows,
        (await db.query("SELECT pending FROM slot_state WHERE slot_key = 'b'")).rows,
      ]).toEqual([true, [], [{ pending: 'none' }]]); const store = await workerStorage(db);
      await db.query('INSERT INTO kernel_schema_migrations (version) VALUES (27)');
      expect(await workerStorage(db)).toBe(store);
      await db.query('UPDATE kernel_runtime_identity SET minimum_worker_schema = 27');
      await expect(workerStorage(db)).rejects.toThrow('incompatible');
    }, { initialize: legacyWorkSchema }),
);

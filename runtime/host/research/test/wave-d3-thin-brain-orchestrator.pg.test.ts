import { expect } from 'vitest';
import {
  factId,
  listLiveFactRows,
  type Db,
  type DbTransaction,
  type FactId,
  type Tick,
} from '@mangekyo/kernel/host-api';
import { blackboardEntryType } from '@mangekyo/module-companion/views/research-blackboard';
import { createLanePreemptionController } from '@mangekyo/temporal';
import { mutateFactAccess, seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { stableId, studioHost } from '../../core/identity.ts';
import { openFacultyBudget } from '../faculty-budget.ts';
import { openResearch } from '../research.ts';
import {
  MAX_SITUATION_BOARD_BYTES,
  assembleSituationBoard,
  consolidateWorkerReports,
  openThinBrainOrchestrator,
  reconcileMasteredPreparations,
} from '../thin-brain-orchestrator.ts';
import {
  admitThreePoolBatch,
  openWorkerPrimitivesRuntime,
  validateWorkerSpec,
  type StructuredWorkerReport,
  type WorkerDispatchSpec,
} from '../worker-primitives.ts';

const GRANT = ['storage', 'background-research'];
const STORAGE = ['storage'];
const idOf = (tag: string, key: string): FactId => factId(stableId('wave-d3', tag, key));
const seedTx = (db: Db, fn: (tx: DbTransaction, tick: Tick) => Promise<void>) =>
  studioHost(db).lockedTx(tx => tx.withLearnerWrite(tick => fn(tx, tick)));

function makeSpec(overrides: Partial<WorkerDispatchSpec> & { trackId: string; scope_fact_ids: readonly FactId[] }) {
  return {
    rootBasis: overrides.trackId,
    pool: 'high_priority' as const,
    goal: 'verify concept',
    allowed_tools: ['inspect_authorized_fact', 'query_graph', 'run_sandbox'],
    context_mode: 'shared_brief' as const,
    budget_micros: 200,
    max_model_calls: 3,
    ...overrides,
  } satisfies WorkerDispatchSpec;
}

studioPgTest('Wave D3 零队头阻塞、<=5KB 态势板、<=3 轮短脉冲、CAS 与 2 轮无进展退避', async db => {
  const [companion] = await loadStudioTestModules('companion');
  const fSlow = idOf('hol', 'slow-fact');
  const fFast = idOf('hol', 'fast-fact');
  const nowMs = Date.now();
  await seedTx(db, async (tx, tick) => {
    await seedStudioFact(tx, tick, fSlow, 'content.asset', { kind: 'concept', title: '慢线概念' }, GRANT);
    await seedStudioFact(tx, tick, fFast, 'content.asset', { kind: 'concept', title: '快线概念' }, GRANT);
  });

  // 1. Oversized situation board is deterministically trimmed to <= 5120 UTF-8 bytes and <= 2 lines per track.
  const hugeTracks = Array.from({ length: 24 }, (_, i) => ({
    trackId: `track-${i}`,
    rootBasis: `basis-${i}`,
    pool: 'long_horizon_prep' as const,
    status: 'active' as const,
    version: 1,
    summaryLines: [`第一行\n换行${'甲'.repeat(120)}`, `第二行${'乙'.repeat(120)}`, '第三行必须裁剪'],
    noProgressStreak: 0,
    lastAuthTick: '1' as Tick,
    updatedAtMs: nowMs,
    scopeFactIds: [fFast],
  }));
  const trimmed = assembleSituationBoard({
    tickId: 't-size',
    nowMs,
    authChangedTick: '1' as Tick,
    mlBriefing: {
      digest: '超长摘要'.repeat(120),
      items: Array.from({ length: 12 }, (_, i) => ({ refId: `r-${i}`, signal: 'drift', score: 0.9 })),
    },
    budget: {
      parentMicros: 1000,
      activeReservedMicros: 200,
      settledSpentMicros: 100,
      remainingMicros: 700,
      totalAllocatedMicros: 300,
    },
    maxConcurrency: 4,
    maxPerRootBasis: 2,
    exploratoryEnabled: true,
    tracks: hugeTracks,
    inFlight: [],
    reports: [],
  });
  expect(trimmed.byteLength).toBeLessThanOrEqual(MAX_SITUATION_BOARD_BYTES);
  expect(trimmed.truncated).toBe(true);
  for (const t of trimmed.board.activeTracks) expect(t.lines.length).toBeLessThanOrEqual(2);

  // 2. 90s slow worker never blocks 8s fast worker harvest, commit, or cancel; tick caps at <= 3 rounds.
  const slowRelease = Promise.withResolvers<void>();
  let slowWorkerId = '';
  let fastWorkerId = '';
  let tickMode: 'dispatch' | 'harvest' | 'cas_stale' | 'no_progress' = 'dispatch';
  const observedBoardBytes: number[] = [];

  const orch = openThinBrainOrchestrator({
    db,
    modules: [companion],
    parentBudgetMicros: 2_000,
    maxDecisionRounds: 10, // hard-clamped to 3
    baseBackoffMs: 60_000,
    now: () => nowMs,
    workerExecutor: async ctx => {
      const opened = await ctx.tools.inspect_authorized_fact(ctx.scopeFactIds[0]!);
      ctx.budget.chargeModelCall(50);
      if (ctx.trackId === 'slow-track') {
        await new Promise<void>(resolve => {
          ctx.signal.addEventListener('abort', () => resolve(), { once: true });
          void slowRelease.promise.then(resolve);
        });
        return { summary: 'slow done', witnesses: [opened.ref], progressVerified: true };
      }
      if (ctx.trackId === 'stall-track') {
        return { summary: 'no new evidence', witnesses: [opened.ref], progressVerified: false };
      }
      return {
        summary: 'fast verified',
        verdict: 'supported',
        progressVerified: true,
        witnesses: [opened.ref],
        findings: [{ targetFactId: fFast, title: '快线发现', summary: '快线验证通过', conceptIds: [fFast] }],
      };
    },
    decide: async ({ round, boardBytes, tools }) => {
      observedBoardBytes.push(boardBytes);
      if (tickMode === 'dispatch') {
        if (round === 1) {
          const out = await tools.dispatch_workers([
            makeSpec({ trackId: 'slow-track', scope_fact_ids: [fSlow], budget_micros: 600 }),
            makeSpec({ trackId: 'fast-track', scope_fact_ids: [fFast], budget_micros: 400 }),
          ]);
          slowWorkerId = out.admitted.find(w => w.trackId === 'slow-track')!.workerId;
          fastWorkerId = out.admitted.find(w => w.trackId === 'fast-track')!.workerId;
        }
        return {
          continueTick: true, // verify orchestrator hard-caps at 3 rounds and yields immediately
          ...(round === 1
            ? {
                trackUpdates: [{
                  trackId: 'fast-track',
                  rootBasis: 'fast-track',
                  expectedVersion: 0,
                  summaryLines: ['L1'],
                }],
              }
            : {}),
        };
      }
      if (tickMode === 'harvest') {
        const reports = await tools.inspect_worker_reports([fastWorkerId]);
        const fast = reports.find(r => r.workerId === fastWorkerId)!;
        expect(fast).toMatchObject({ status: 'completed', progressVerified: true, summary: 'fast verified' });
        expect(fast.witnesses).toHaveLength(1);
        const cancelled = await tools.cancel_workers([slowWorkerId], 'superseded_by_fast');
        expect(cancelled[0]?.cancelled).toBe(true);
        expect(cancelled[0]?.spentMicros).toBe(50);
        expect(cancelled[0]?.releasedMicros).toBe(550);
        return {
          continueTick: false,
          publishBlackboardFindings: [{ summary: '快线收割落盘', witnesses: fast.witnesses }],
        };
      }
      if (tickMode === 'cas_stale') {
        return {
          continueTick: false,
          trackUpdates: [{
            trackId: 'fast-track',
            rootBasis: 'fast-track',
            expectedVersion: 0,
            summaryLines: ['stale'],
          }],
        };
      }
      await tools.dispatch_workers([makeSpec({ trackId: 'stall-track', scope_fact_ids: [fFast], budget_micros: 200 })]);
      return { continueTick: false };
    },
  });

  try {
    const t1Start = performance.now();
    const t1 = await orch.runTick({ tickId: 'tick-1' });
    expect(performance.now() - t1Start).toBeLessThan(1_000);
    expect(t1.status).toBe('yielded');
    expect(t1.roundsUsed).toBe(3);
    expect(t1.inFlightCount).toBeGreaterThanOrEqual(1);
    expect(observedBoardBytes.every(b => b <= MAX_SITUATION_BOARD_BYTES)).toBe(true);

    // Wait only for fast worker; slow worker stays in-flight!
    await orch.workers.waitForAnySettled(2_000);
    expect(orch.workers.inFlight().some(w => w.workerId === slowWorkerId)).toBe(true);

    tickMode = 'harvest';
    const t2 = await orch.runTick({ tickId: 'tick-2' });
    expect(t2.status).toBe('yielded');
    expect(t2.inFlightCount).toBe(0);
    expect(t2.consolidatedCards).toHaveLength(1);
    expect(orch.workers.budgetSnapshot().settledSpentMicros).toBe(100);
    expect(orch.workers.budgetSnapshot().remainingMicros).toBe(1_900);

    // Blackboard fact written strictly by orchestrator lockedTx.
    const bbRows = await studioHost(db).snapshot(tx =>
      listLiveFactRows(tx, { types: [blackboardEntryType], limit: 10 }),
    );
    expect(bbRows.some(r => (r.data as { ownerRunId?: string }).ownerRunId === 'tick-2')).toBe(true);

    // CAS rejects stale expectedVersion.
    tickMode = 'cas_stale';
    const t3 = await orch.runTick({ tickId: 'tick-3' });
    expect(t3.casConflicts).toContain('fast-track');

    // 2 consecutive no-progress rounds transition track to WAIT with exponential backoff.
    tickMode = 'no_progress';
    await orch.runTick({ tickId: 'tick-4a' });
    await orch.workers.waitForAllSettled(2_000);
    await orch.runTick({ tickId: 'tick-4b' });
    await orch.workers.waitForAllSettled(2_000);
    await orch.runTick({ tickId: 'tick-4c' });

    // Stateless rehydration on a brand-new orchestrator instance recovers WAIT track & cards from PG18.
    const fresh = openThinBrainOrchestrator({
      db,
      parentBudgetMicros: 500,
      now: () => nowMs,
      workerExecutor: async () => ({ summary: 'unused' }),
      decide: async () => ({ continueTick: false }),
    });
    try {
      const tracks = await fresh.readTrackStates();
      const stalled = tracks.find(t => t.trackId === 'stall-track');
      expect(stalled).toMatchObject({ status: 'WAIT', noProgressStreak: 2 });
      expect(stalled?.waitUntilMs).toBe(nowMs + 60_000);
      expect(await fresh.readLearnerCards()).toHaveLength(1);
      const waitCheck = await fresh.workers.dispatch_workers(
        [makeSpec({ trackId: 'stall-track', scope_fact_ids: [fFast] })],
        { waitingTrackIds: new Set(['stall-track']) },
      );
      expect(waitCheck.deferred).toMatchObject([{ trackId: 'stall-track', reason: 'track_in_wait_backoff' }]);
    } finally {
      await fresh.dispose();
    }
  } finally {
    slowRelease.resolve();
    await orch.dispose();
  }
});

studioPgTest('Wave D3 只读硬锁、blind 盲审隔离、scope_fact_ids 最小权限与见证复验', async db => {
  const allowedA = idOf('iso', 'a');
  const allowedC = idOf('iso', 'c');
  const outsideB = idOf('iso', 'b');
  const storageOnly = idOf('iso', 'storage');
  const heldFact = idOf('iso', 'held');
  await seedTx(db, async (tx, tick) => {
    await seedStudioFact(tx, tick, allowedA, 'content.asset', { kind: 'concept', title: 'A' }, GRANT);
    await seedStudioFact(tx, tick, allowedC, 'content.asset', { kind: 'concept', title: 'C' }, GRANT);
    await seedStudioFact(tx, tick, outsideB, 'content.asset', { kind: 'concept', title: 'OUTSIDE_SECRET' }, GRANT);
    await seedStudioFact(tx, tick, storageOnly, 'content.asset', { kind: 'concept', title: 'STORAGE_ONLY' }, STORAGE);
    await seedStudioFact(tx, tick, heldFact, 'content.asset', { kind: 'concept', title: 'HELD_SECRET' }, GRANT);
    await seedStudioFact(
      tx, tick, idOf('iso', 'hold'), 'companion.memoryHold', { target: heldFact, held: true }, STORAGE,
    );
    await seedStudioFact(tx, tick, idOf('iso', 'edge-in'), 'content.knowledgeEdge', {
      kind: 'prerequisite', from: { sourceUse: { id: allowedA } }, to: { sourceUse: { id: allowedC } },
    }, GRANT);
    await seedStudioFact(tx, tick, idOf('iso', 'edge-out'), 'content.knowledgeEdge', {
      kind: 'prerequisite', from: { sourceUse: { id: allowedA } }, to: { sourceUse: { id: outsideB } },
    }, GRANT);
  });

  const beforeCount = (await studioHost(db).snapshot(tx => listLiveFactRows(tx, { limit: 100 }))).length;
  const seenContexts: { mode: string; raw: string }[] = [];

  const runtime = openWorkerPrimitivesRuntime({
    db,
    parentBudgetMicros: 1_000,
    sandbox: async req => ({ ok: true, lang: req.language }),
    executor: async ctx => {
      seenContexts.push({
        mode: ctx.contextMode,
        raw: JSON.stringify({ brief: ctx.sharedBrief, conclusions: ctx.upstreamConclusions }),
      });
      const factA = await ctx.tools.inspect_authorized_fact(allowedA);
      await expect(ctx.tools.inspect_authorized_fact(outsideB)).rejects.toMatchObject({
        responseCode: 'scope_fact_denied',
      });
      await expect(ctx.tools.inspect_authorized_fact(storageOnly)).rejects.toThrow();
      await expect(ctx.tools.inspect_authorized_fact(heldFact)).rejects.toMatchObject({ responseCode: 'memory_held' });
      const edges = await ctx.tools.query_graph([allowedA]);
      expect(edges.map(e => e.toId)).toEqual([allowedC]);
      expect(() => ctx.tools.attemptWrite('companion.recordBlackboard', {})).toThrow();
      await expect(ctx.tools.invokeTool('save_page', {})).rejects.toMatchObject({
        responseCode: 'readonly_write_denied',
      });
      const sb = await ctx.tools.run_sandbox({
        language: 'python',
        sourceCode: 'print(1)',
        limits: { timeoutMs: 1_000, memoryMb: 64, maxOutputBytes: 4_096 },
        cases: [],
      });
      expect(sb).toMatchObject({ ok: true });
      return {
        summary: 'inspected',
        witnesses: [factA.ref, { id: outsideB, rev: 1, epoch: '0' as Tick, type: 'content.asset' }],
      };
    },
  });

  try {
    const out = await runtime.dispatch_workers([
      makeSpec({ trackId: 'bad-tool', scope_fact_ids: [allowedA], allowed_tools: ['save_page'] }),
      makeSpec({
        workerId: 'w-blind',
        trackId: 't-blind',
        scope_fact_ids: [allowedA, allowedC, storageOnly, heldFact],
        context_mode: 'blind',
        shared_brief: 'UPSTREAM_BIAS_BRIEF',
        upstream_conclusions: ['UPSTREAM_BIAS_CONCLUSION'],
      }),
      makeSpec({
        workerId: 'w-shared',
        trackId: 't-shared',
        scope_fact_ids: [allowedA, allowedC, storageOnly, heldFact],
        context_mode: 'shared_brief',
        shared_brief: 'AUTHORIZED_BRIEF',
      }),
    ]);
    expect(out.rejected).toMatchObject([{ trackId: 'bad-tool', reason: 'tool_not_allowed' }]);
    expect(out.admitted).toHaveLength(2);
    expect(await runtime.waitForAllSettled(2_000)).toBe(true);

    const blindCtx = seenContexts.find(c => c.mode === 'blind')!;
    expect(blindCtx.raw).not.toContain('UPSTREAM_BIAS_BRIEF');
    expect(blindCtx.raw).not.toContain('UPSTREAM_BIAS_CONCLUSION');
    expect(seenContexts.find(c => c.mode === 'shared_brief')!.raw).toContain('AUTHORIZED_BRIEF');

    const reports = await runtime.inspect_worker_reports(['w-blind']);
    expect(reports[0]!.writeViolations).toHaveLength(2);
    expect(reports[0]!.witnesses.map(w => w.id)).toEqual([allowedA]);
    expect(reports[0]!.rejectedWitnessIds).toContain(outsideB);

    // Zero writes to PG18 facts ledger from read-only workers.
    const afterCount = (await studioHost(db).snapshot(tx => listLiveFactRows(tx, { limit: 100 }))).length;
    expect(afterCount).toBe(beforeCount);

    // Post-completion revocation invalidates witnesses at harvest time.
    await mutateFactAccess(db, allowedA, { purpose: STORAGE, bumpEpoch: true });
    const rechecked = await runtime.inspect_worker_reports(['w-blind']);
    expect(rechecked[0]!.witnesses).toHaveLength(0);
    expect(rechecked[0]!.rejectedWitnessIds).toContain(allowedA);
  } finally {
    await runtime.dispose();
  }
});

studioPgTest('Wave D3 树形微美元零超支、单线限额与三池保底/空闲互借/可归零探索池', async db => {
  const [activity, companion] = await loadStudioTestModules('activity', 'companion');
  await openResearch(db, activity, companion).configure({
    revision: 0,
    enabled: true,
    requestId: 'd3-budget-cfg',
    dailyBudgetUsd: 0.01,
    confirmPaidResearch: true,
  });
  const f1 = idOf('pool', 'f1');
  await seedTx(db, (tx, tick) => seedStudioFact(tx, tick, f1, 'content.asset', { kind: 'concept', title: 'P' }, GRANT));

  // Pure 3-pool admission: contention floors, single rootBasis cap, idle borrowing, exploratory zeroing.
  const mk = (id: string, pool: WorkerDispatchSpec['pool'], rootBasis: string) =>
    validateWorkerSpec(makeSpec({ workerId: id, trackId: id, pool, rootBasis, scope_fact_ids: [f1] }));
  const unwrap = (r: ReturnType<typeof validateWorkerSpec>) => {
    if (!r.ok) throw new Error(r.reason);
    return r.spec;
  };
  const floors = { high_priority: 2, long_horizon_prep: 1, exploratory: 1 };

  const contended = admitThreePoolBatch(
    [
      unwrap(mk('h1', 'high_priority', 'b1')),
      unwrap(mk('h2', 'high_priority', 'b2')),
      unwrap(mk('h3', 'high_priority', 'b3')),
      unwrap(mk('p1', 'long_horizon_prep', 'b4')),
      unwrap(mk('e1', 'exploratory', 'b5')),
    ],
    [],
    { maxConcurrency: 4, maxPerRootBasis: 2, poolFloors: floors, exploratoryEnabled: true },
  );
  expect(contended.admitted.map(s => s.pool).sort()).toEqual([
    'exploratory',
    'high_priority',
    'high_priority',
    'long_horizon_prep',
  ]);

  const singleBasis = admitThreePoolBatch(
    [
      unwrap(mk('s1', 'high_priority', 'same')),
      unwrap(mk('s2', 'high_priority', 'same')),
      unwrap(mk('s3', 'high_priority', 'same')),
    ],
    [],
    { maxConcurrency: 4, maxPerRootBasis: 2, poolFloors: floors, exploratoryEnabled: true },
  );
  expect(singleBasis.admitted).toHaveLength(2);
  expect(singleBasis.deferred).toMatchObject([{ spec: { workerId: 's3' }, reason: 'root_basis_cap' }]);

  const borrowed = admitThreePoolBatch(
    [
      unwrap(mk('l1', 'long_horizon_prep', 'b1')),
      unwrap(mk('l2', 'long_horizon_prep', 'b2')),
      unwrap(mk('l3', 'long_horizon_prep', 'b3')),
    ],
    [],
    { maxConcurrency: 4, maxPerRootBasis: 2, poolFloors: floors, exploratoryEnabled: true },
  );
  expect(borrowed.admitted).toHaveLength(3);

  const zeroed = admitThreePoolBatch(
    [unwrap(mk('e0', 'exploratory', 'b1')), unwrap(mk('p0', 'long_horizon_prep', 'b2'))],
    [],
    { maxConcurrency: 4, maxPerRootBasis: 2, poolFloors: floors, exploratoryEnabled: false },
  );
  expect(zeroed.admitted.map(s => s.workerId)).toEqual(['p0']);
  expect(zeroed.deferred).toMatchObject([{ spec: { workerId: 'e0' }, reason: 'exploratory_zeroed' }]);

  // Tree micro-dollar zero-escape backed by PG18 faculty budget reservation.
  const runtime = openWorkerPrimitivesRuntime({
    db,
    parentBudgetMicros: 1_000,
    reserveParentSpend: openFacultyBudget(db, 0).reserve,
    executor: async ctx => {
      ctx.budget.chargeModelCall(250);
      expect(() => ctx.budget.chargeModelCall(Number.NaN)).toThrow();
      expect(() => ctx.budget.chargeModelCall(400)).toThrow(); // 250 + 400 > 600 cap
      const opened = await ctx.tools.inspect_authorized_fact(f1);
      return { summary: 'bounded', witnesses: [opened.ref] };
    },
  });
  try {
    const res = await runtime.dispatch_workers([
      makeSpec({ workerId: 'b-ok', trackId: 't1', scope_fact_ids: [f1], budget_micros: 600 }),
      makeSpec({ workerId: 'b-over', trackId: 't2', scope_fact_ids: [f1], budget_micros: 500 }),
      makeSpec({ workerId: 'b-neg', trackId: 't3', scope_fact_ids: [f1], budget_micros: -1 }),
      makeSpec({ workerId: 'b-calls', trackId: 't4', scope_fact_ids: [f1], budget_micros: 100, max_model_calls: 7 }),
    ]);
    expect(res.admitted.map(w => w.workerId)).toEqual(['b-ok']);
    expect(res.rejected).toEqual([
      { workerId: 'b-neg', trackId: 't3', reason: 'invalid_budget' },
      { workerId: 'b-calls', trackId: 't4', reason: 'invalid_max_model_calls' },
      { workerId: 'b-over', trackId: 't2', reason: 'budget_exceeded' },
    ]);
    await runtime.waitForAllSettled(2_000);
    const [rep] = await runtime.inspect_worker_reports(['b-ok']);
    expect(rep).toMatchObject({ status: 'completed', reservedMicros: 600, spentMicros: 250, releasedMicros: 350 });
    expect(runtime.budgetSnapshot().totalAllocatedMicros).toBe(250);
    expect(runtime.budgetSnapshot().remainingMicros).toBe(750);
  } finally {
    await runtime.dispose();
  }
});

for (const trigger of ['revoke', 'memoryHold', 'carePause', 'foreground'] as const) {
  studioPgTest(`Wave D3 <200ms 整树熔断与精确微美元结算: ${trigger}`, async db => {
    const [companion] = await loadStudioTestModules('companion');
    const care = openCarePause(db, companion);
    const preemption = createLanePreemptionController();
    const f1 = idOf('abort', trigger);
    await seedTx(db, (tx, tick) =>
      seedStudioFact(tx, tick, f1, 'content.asset', { kind: 'concept', title: trigger }, GRANT),
    );

    let running = 0;
    const bothStarted = Promise.withResolvers<void>();
    const runtime = openWorkerPrimitivesRuntime({
      db,
      parentBudgetMicros: 1_000,
      preemption,
      barrierPollMs: 15,
      executor: async ctx => {
        await ctx.tools.inspect_authorized_fact(f1);
        ctx.budget.chargeModelCall(120);
        running += 1;
        if (running === 2) bothStarted.resolve();
        await new Promise<void>(resolve => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
        return { summary: 'aborted' };
      },
    });
    let releaseFg: (() => void) | undefined;
    try {
      const out = await runtime.dispatch_workers([
        makeSpec({
          workerId: `w1-${trigger}`, trackId: 't1', rootBasis: 'b1', scope_fact_ids: [f1], budget_micros: 400,
        }),
        makeSpec({
          workerId: `w2-${trigger}`, trackId: 't2', rootBasis: 'b2', scope_fact_ids: [f1], budget_micros: 400,
        }),
      ]);
      expect(out.admitted).toHaveLength(2);
      await bothStarted.promise;

      const t0 = performance.now();
      if (trigger === 'revoke') await mutateFactAccess(db, f1, { purpose: STORAGE, bumpEpoch: true });
      else if (trigger === 'memoryHold') {
        await seedTx(db, (tx, tick) =>
          seedStudioFact(tx, tick, idOf('hold', trigger), 'companion.memoryHold', { target: f1, held: true }, STORAGE),
        );
      } else if (trigger === 'carePause') await care.pause(`d3-${trigger}`);
      else releaseFg = preemption.beginInteractive();

      expect(await runtime.waitForAllSettled(1_000)).toBe(true);
      const elapsedMs = performance.now() - t0;

      expect(elapsedMs).toBeLessThan(200);
      expect(runtime.treeSignal.aborted).toBe(true);
      const reports = await runtime.inspect_worker_reports();
      expect(reports).toHaveLength(2);
      for (const r of reports) {
        expect(r.status).toBe('auth_aborted');
        expect(r.spentMicros).toBe(120);
        expect(r.releasedMicros).toBe(280);
      }
      expect(runtime.budgetSnapshot().settledSpentMicros).toBe(240);
      expect(runtime.budgetSnapshot().remainingMicros).toBe(760);
    } finally {
      releaseFg?.();
      await runtime.dispose();
    }
  });
}

studioPgTest('Wave D3 同源聚合为 1 卡、盲审剔除假阳性、抢先独立答对静默撤回与前台零内部字段', async db => {
  const src = idOf('cons', 'source');
  const conceptA = idOf('cons', 'concept-a');
  const conceptB = idOf('cons', 'concept-b');
  const nowMs = Date.now();
  await seedTx(db, async (tx, tick) => {
    await seedStudioFact(tx, tick, src, 'content.asset', { kind: 'concept', title: 'S' }, GRANT);
    await seedStudioFact(tx, tick, conceptA, 'content.asset', { kind: 'concept', title: 'CA' }, GRANT);
    await seedStudioFact(tx, tick, conceptB, 'content.asset', { kind: 'concept', title: 'CB' }, GRANT);
  });

  const witnessA = { id: conceptA, rev: 1, epoch: '0' as Tick, type: 'content.asset' };
  const witnessB = { id: conceptB, rev: 1, epoch: '0' as Tick, type: 'content.asset' };
  const reports: StructuredWorkerReport[] = [
    {
      workerId: 'w1', trackId: 'tr1', rootBasis: 'b1', pool: 'high_priority', context_mode: 'shared_brief',
      status: 'completed', summary: '线索一', verdict: 'supported', progressVerified: true,
      witnesses: [witnessA], rejectedWitnessIds: [],
      findings: [{ sourceId: src, chapterId: 'ch-3', conceptIds: [conceptA], title: '第三章易错', summary: '符号漏判' }],
      reservedMicros: 200, spentMicros: 80, releasedMicros: 120, modelCallsUsed: 1, writeViolations: [],
      startedAtMs: nowMs, finishedAtMs: nowMs,
    },
    {
      workerId: 'w2', trackId: 'tr2', rootBasis: 'b2', pool: 'long_horizon_prep', context_mode: 'shared_brief',
      status: 'completed', summary: '线索二', verdict: 'supported', progressVerified: true,
      witnesses: [witnessA], rejectedWitnessIds: [],
      findings: [{ sourceId: src, chapterId: 'ch-3', conceptIds: [conceptA], summary: '边界条件遗漏' }],
      reservedMicros: 200, spentMicros: 70, releasedMicros: 130, modelCallsUsed: 1, writeViolations: [],
      startedAtMs: nowMs, finishedAtMs: nowMs,
    },
    {
      workerId: 'w3', trackId: 'tr3', rootBasis: 'b3', pool: 'exploratory', context_mode: 'shared_brief',
      status: 'completed', summary: '疑似假阳性', verdict: 'supported', progressVerified: true,
      witnesses: [witnessB], rejectedWitnessIds: [],
      findings: [{ sourceId: src, chapterId: 'ch-9', conceptIds: [conceptB], summary: '假阳性结论' }],
      reservedMicros: 200, spentMicros: 60, releasedMicros: 140, modelCallsUsed: 1, writeViolations: [],
      startedAtMs: nowMs, finishedAtMs: nowMs,
    },
    {
      workerId: 'w4-blind', trackId: 'tr3', rootBasis: 'b3', pool: 'high_priority', context_mode: 'blind',
      status: 'completed', summary: '盲审反证', verdict: 'refuted', progressVerified: true,
      witnesses: [witnessB], rejectedWitnessIds: [],
      findings: [{ sourceId: src, chapterId: 'ch-9', conceptIds: [conceptB], summary: '反证推翻', verdict: 'refuted' }],
      reservedMicros: 200, spentMicros: 60, releasedMicros: 140, modelCallsUsed: 1, writeViolations: [],
      startedAtMs: nowMs, finishedAtMs: nowMs,
    },
  ];

  const cards = consolidateWorkerReports(reports, nowMs);
  expect(cards).toHaveLength(1);
  expect(cards[0]!.summary).toContain('符号漏判');
  expect(cards[0]!.summary).toContain('边界条件遗漏');
  expect(cards[0]!.undoToken).toBeTruthy();

  const reconciled = reconcileMasteredPreparations(cards, new Set([conceptA]), nowMs + 10);
  expect(reconciled.withdrawnIds).toEqual([cards[0]!.cardId]);
  expect(reconciled.updated[0]!.status).toBe('withdrawn_mastered');

  // End-to-end PG18 orchestrator consolidation -> learner-visible projection -> silent withdrawal on mastery.
  let step = 0;
  const orch = openThinBrainOrchestrator({
    db,
    parentBudgetMicros: 1_000,
    now: () => nowMs,
    workerExecutor: async ctx => {
      const opened = await ctx.tools.inspect_authorized_fact(conceptA);
      return {
        summary: 'ok',
        verdict: 'supported',
        progressVerified: true,
        witnesses: [opened.ref],
        findings: [{ sourceId: src, chapterId: 'ch-3', conceptIds: [conceptA], title: '第三章提醒', summary: ctx.goal }],
      };
    },
    decide: async ({ tools }) => {
      step += 1;
      if (step === 1) {
        await tools.dispatch_workers([
          makeSpec({ trackId: 'c1', rootBasis: 'b1', scope_fact_ids: [conceptA], goal: '要点甲' }),
          makeSpec({ trackId: 'c2', rootBasis: 'b2', scope_fact_ids: [conceptA], goal: '要点乙' }),
        ]);
      }
      return { continueTick: false };
    },
  });
  try {
    await orch.runTick({ tickId: 'cons-1' });
    expect(await orch.workers.waitForAllSettled(2_000)).toBe(true);
    const t2 = await orch.runTick({ tickId: 'cons-2' });
    expect(t2.consolidatedCards).toHaveLength(1);
    const visibleJson = JSON.stringify(t2.consolidatedCards[0]);
    for (const leaked of ['trackId', 'workerId', 'mlScore', 'blind', 'witnesses', 'researchInquiry', 'budget_micros']) {
      expect(visibleJson).not.toContain(leaked);
    }
    const t3 = await orch.runTick({ tickId: 'cons-3', masteredConceptIds: [conceptA] });
    expect(t3.withdrawnCardIds).toHaveLength(1);
    expect(await orch.readLearnerCards()).toHaveLength(0);
    await mutateFactAccess(db, conceptA, { purpose: STORAGE, bumpEpoch: true });
    expect(await orch.readLearnerCards()).toHaveLength(0);
  } finally {
    await orch.dispose();
  }
});

import { expect } from 'vitest';
import {
  commandId,
  eraseOriginal,
  factId,
  listLiveFactRows,
  proveAuthDisjoint,
  readAuthChangedTick,
  type Db,
  type DbTransaction,
  type FactId,
  type Tick,
} from '@mangekyo/kernel/host-api';
import { interactiveCheck, interactiveCheckType } from '@mangekyo/module-activity/views/interactive-check';
import { blackboardEntryType } from '@mangekyo/module-companion/views/research-blackboard';
import { workbookSelfEvaluationType } from '@mangekyo/module-learner/views/workbook-review-values';
import { createLanePreemptionController } from '@mangekyo/temporal';
import { mutateFactAccess, seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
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
  createBoundedSnapshotGate,
  openWorkerPrimitivesRuntime,
  resolveAdmittedSandbox,
  validateWorkerSpec,
  verifyWitnessClosure,
  type StructuredWorkerReport,
  type WorkerDispatchSpec,
} from '../worker-primitives.ts';

const GRANT = ['storage', 'background-research'];
const STORAGE = ['storage'];
const idOf = (tag: string, key: string): FactId => factId(stableId('wave-d3', tag, key));
const seedTx = (db: Db, fn: (tx: DbTransaction, tick: Tick) => Promise<void>) =>
  studioHost(db).lockedTx(tx => tx.withLearnerWrite(tick => fn(tx, tick)));

function makeSpec(
  overrides: Partial<WorkerDispatchSpec> & { trackId: string; scope_fact_ids: readonly FactId[] },
) {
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
    await seedStudioFact(tx, tick, fSlow, 'content.asset', { kind: 'concept', title: '慢线' }, GRANT);
    await seedStudioFact(tx, tick, fFast, 'content.asset', { kind: 'concept', title: '快线' }, GRANT);
  });

  // C3: Oversized situation board (including huge tickId/campaign) trimmed strictly <= 5120B with truncated=true.
  const hugeTracks = Array.from({ length: 24 }, (_, i) => ({
    trackId: `track-${i}-${'T'.repeat(80)}`,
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
    tickId: `tick-${'X'.repeat(8_000)}`,
    nowMs,
    authChangedTick: '1' as Tick,
    campaign: { phase: 'P'.repeat(2_000), allowNewBlindSpots: true, calmShield: false, daysToExam: 10 },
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
  expect(trimmed.board.truncated).toBe(true);
  for (const t of trimmed.board.activeTracks) expect(t.lines.length).toBeLessThanOrEqual(2);

  // Count-only truncation (17 tiny tracks < 5KB) also sets truncated=true.
  const countTrimmed = assembleSituationBoard({
    tickId: 't-cnt',
    nowMs,
    authChangedTick: '1' as Tick,
    budget: {
      parentMicros: 100,
      activeReservedMicros: 0,
      settledSpentMicros: 0,
      remainingMicros: 100,
      totalAllocatedMicros: 0,
    },
    maxConcurrency: 4,
    maxPerRootBasis: 2,
    exploratoryEnabled: true,
    tracks: Array.from({ length: 17 }, (_, i) => ({
      trackId: `k${i}`,
      rootBasis: `b${i}`,
      pool: 'high_priority' as const,
      status: 'active' as const,
      version: 1,
      summaryLines: ['ok'],
      noProgressStreak: 0,
      lastAuthTick: '1' as Tick,
      updatedAtMs: nowMs,
      scopeFactIds: [],
    })),
    inFlight: [],
    reports: [],
  });
  expect(countTrimmed.truncated).toBe(true);
  expect(countTrimmed.board.truncated).toBe(true);

  const slowRelease = Promise.withResolvers<void>();
  let slowWorkerId = '';
  let fastWorkerId = '';
  let tickMode: 'dispatch' | 'harvest' | 'cas_same_tick' | 'no_progress' | 'harvest_only' | 'clear_wait' =
    'dispatch';
  const observedBoardBytes: number[] = [];

  const orch = openThinBrainOrchestrator({
    db,
    modules: [companion],
    parentBudgetMicros: 2_000,
    maxDecisionRounds: 10,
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
          continueTick: true,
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
        expect(Object.isFrozen(fast)).toBe(true);
        const cancelled = await tools.cancel_workers([slowWorkerId], 'superseded_by_fast');
        expect(cancelled[0]?.cancelled).toBe(true);
        expect(cancelled[0]?.spentMicros).toBe(50);
        expect(cancelled[0]?.releasedMicros).toBe(550);
        return {
          continueTick: false,
          publishBlackboardFindings: [
            { workerId: fastWorkerId, summary: '快线收割落盘', witnesses: fast.witnesses },
            // S5: Forged blackboard witness outside worker closure must be rejected.
            {
              summary: '伪造黑板证据',
              witnesses: [{ id: fSlow, rev: 1, epoch: '0' as Tick, type: 'content.asset' }],
            },
          ],
        };
      }
      if (tickMode === 'cas_same_tick') {
        // C5: Two intents in the same tick; second stale expectedVersion conflicts against trackWrites.
        return {
          continueTick: false,
          trackUpdates: [
            { trackId: 'fast-track', rootBasis: 'fast-track', expectedVersion: 2, summaryLines: ['v3'] },
            { trackId: 'fast-track', rootBasis: 'fast-track', expectedVersion: 2, summaryLines: ['stale'] },
            { trackId: 'fast-track', rootBasis: 'fast-track', expectedVersion: 3, summaryLines: ['v4'] },
          ],
        };
      }
      if (tickMode === 'harvest_only') {
        return { continueTick: false };
      }
      if (tickMode === 'clear_wait') {
        // C10: Transitioning WAIT -> active clears waitUntilMs with zero JSONB shallow-merge residue.
        return {
          continueTick: false,
          trackUpdates: [{
            trackId: 'stall-track',
            rootBasis: 'stall-track',
            expectedVersion: 2,
            status: 'active',
            summaryLines: ['resumed'],
          }],
        };
      }
      await tools.dispatch_workers([
        makeSpec({ trackId: 'stall-track', scope_fact_ids: [fFast], budget_micros: 200 }),
      ]);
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

    await orch.workers.waitForAnySettled(2_000);
    expect(orch.workers.inFlight().some(w => w.workerId === slowWorkerId)).toBe(true);

    tickMode = 'harvest';
    const t2 = await orch.runTick({ tickId: 'tick-2' });
    expect(t2.status).toBe('yielded');
    expect(t2.inFlightCount).toBe(0);
    expect(t2.consolidatedCards).toHaveLength(1);
    expect(t2.rejectedFindings).toBe(1);
    expect(orch.workers.budgetSnapshot().settledSpentMicros).toBe(100);
    expect(orch.workers.budgetSnapshot().remainingMicros).toBe(1_900);

    const bbRows = await studioHost(db).snapshot(tx =>
      listLiveFactRows(tx, { types: [blackboardEntryType], limit: 10 }),
    );
    expect(bbRows.some(r => (r.data as { ownerRunId?: string }).ownerRunId === 'tick-2')).toBe(true);
    expect(bbRows.some(r => (r.data as { summary?: string }).summary === '伪造黑板证据')).toBe(false);

    // C5: Same-tick CAS conflict + sequential increment to version 4.
    tickMode = 'cas_same_tick';
    const t3 = await orch.runTick({ tickId: 'tick-3' });
    expect(t3.casConflicts).toEqual(['fast-track']);
    const afterCas = (await orch.readTrackStates()).find(t => t.trackId === 'fast-track');
    expect(afterCas).toMatchObject({ version: 4, summaryLines: ['v4'] });

    // 2 consecutive no-progress rounds transition track to WAIT with exponential backoff.
    tickMode = 'no_progress';
    await orch.runTick({ tickId: 'tick-4a' });
    await orch.workers.waitForAllSettled(2_000);
    await orch.runTick({ tickId: 'tick-4b' });
    await orch.workers.waitForAllSettled(2_000);
    tickMode = 'harvest_only';
    await orch.runTick({ tickId: 'tick-4c' });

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

    // C10: Clearing waitUntilMs persists cleanly with zero JSONB shallow-merge residue.
    tickMode = 'clear_wait';
    await orch.runTick({ tickId: 'tick-5' });
    const cleared = (await orch.readTrackStates()).find(t => t.trackId === 'stall-track');
    expect(cleared).toMatchObject({ status: 'active', version: 3 });
    expect(cleared?.waitUntilMs).toBeUndefined();
  } finally {
    slowRelease.resolve();
    await orch.dispose();
  }
});

studioPgTest('Wave D3 只读硬锁、blind 隔离、S1 沙箱准入、S2/S3 图谱权限与 S4 传递闭包', async db => {
  const allowedA = idOf('iso', 'a');
  const allowedC = idOf('iso', 'c');
  const outsideB = idOf('iso', 'b');
  const storageOnly = idOf('iso', 'storage');
  const heldFact = idOf('iso', 'held');
  const curiosityFact = idOf('iso', 'curiosity');
  const turnOnlyFact = idOf('iso', 'turn-only');
  const edgeIn = idOf('iso', 'edge-in');
  const edgeUnscoped = idOf('iso', 'edge-unscoped');
  const edgeOut = idOf('iso', 'edge-out');
  const edgeCuriosity = idOf('iso', 'edge-curiosity');
  const depRoot = idOf('iso', 'dep-root');
  const depLeaf = idOf('iso', 'dep-leaf');
  const cycA = idOf('iso', 'cyc-a');
  const cycB = idOf('iso', 'cyc-b');

  await seedTx(db, async (tx, tick) => {
    await seedStudioFact(tx, tick, allowedA, 'content.asset', { kind: 'concept', title: 'A' }, GRANT);
    await seedStudioFact(tx, tick, allowedC, 'content.asset', { kind: 'concept', title: 'C' }, GRANT);
    await seedStudioFact(tx, tick, outsideB, 'content.asset', { kind: 'concept', title: 'OUTSIDE' }, GRANT);
    await seedStudioFact(tx, tick, storageOnly, 'content.asset', { kind: 'concept', title: 'STORAGE' }, STORAGE);
    await seedStudioFact(tx, tick, heldFact, 'content.asset', { kind: 'concept', title: 'HELD' }, GRANT);
    await seedStudioFact(
      tx, tick, idOf('iso', 'hold'), 'companion.memoryHold', { target: heldFact, held: true }, STORAGE,
    );
    await seedStudioFact(
      tx, tick, curiosityFact, 'content.asset', { kind: 'concept', title: 'WILD', curiosityWilderness: true }, GRANT,
    );
    await seedStudioFact(
      tx, tick, turnOnlyFact, 'content.asset', { kind: 'concept', title: 'EPHEM', turnOnly: true }, GRANT,
    );
    await seedStudioFact(tx, tick, edgeIn, 'content.knowledgeEdge', {
      kind: 'prerequisite', from: { sourceUse: { id: allowedA } }, to: { sourceUse: { id: allowedC } },
    }, GRANT);
    await seedStudioFact(tx, tick, edgeUnscoped, 'content.knowledgeEdge', {
      kind: 'supports', from: { sourceUse: { id: allowedA } }, to: { sourceUse: { id: allowedC } },
    }, GRANT);
    await seedStudioFact(tx, tick, edgeOut, 'content.knowledgeEdge', {
      kind: 'prerequisite', from: { sourceUse: { id: allowedA } }, to: { sourceUse: { id: outsideB } },
    }, GRANT);
    await seedStudioFact(tx, tick, edgeCuriosity, 'content.knowledgeEdge', {
      kind: 'prerequisite', from: { sourceUse: { id: allowedA } }, to: { sourceUse: { id: curiosityFact } },
    }, GRANT);
    await seedStudioFact(tx, tick, depRoot, 'content.asset', { kind: 'concept', title: 'ROOT' }, GRANT);
    await seedStudioFact(tx, tick, depLeaf, 'content.asset', {
      kind: 'concept', title: 'LEAF', basis: [{ id: depRoot, rev: 1 }],
    }, GRANT);
    await seedStudioFact(tx, tick, cycA, 'content.asset', {
      kind: 'concept', title: 'CA', basis: [{ id: cycB }],
    }, GRANT);
    await seedStudioFact(tx, tick, cycB, 'content.asset', {
      kind: 'concept', title: 'CB', basis: [{ id: cycA }],
    }, GRANT);
  });

  // S1: Default runtime without admitted sandbox fails closed; production without image fails closed.
  const noSandboxRt = openWorkerPrimitivesRuntime({
    db,
    parentBudgetMicros: 200,
    sandboxEnv: { NODE_ENV: 'production' },
    sandbox: async () => ({ ok: true }),
    executor: async ctx => {
      await expect(ctx.tools.run_sandbox({
        language: 'python',
        sourceCode: 'print(1)',
        limits: { timeoutMs: 1_000, memoryMb: 64, maxOutputBytes: 1_024 },
        cases: [],
      })).rejects.toMatchObject({ responseCode: 'sandbox_unavailable' });
      return { summary: 'checked' };
    },
  });
  try {
    await noSandboxRt.dispatch_workers([makeSpec({ trackId: 'sb-deny', scope_fact_ids: [allowedA] })]);
    expect(await noSandboxRt.waitForAllSettled(2_000)).toBe(true);
  } finally {
    await noSandboxRt.dispose();
  }

  const beforeCount = (await studioHost(db).snapshot(tx => listLiveFactRows(tx, { limit: 100 }))).length;
  const seenContexts: { mode: string; raw: string }[] = [];
  const seenSandboxReqs: unknown[] = [];

  const runtime = openWorkerPrimitivesRuntime({
    db,
    parentBudgetMicros: 1_000,
    sandboxEnv: {},
    maxWorkerSandboxCalls: 1,
    sandboxCallCostMicros: 15,
    sandbox: async req => {
      seenSandboxReqs.push(req);
      return { ok: true, lang: req.language };
    },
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
      await expect(ctx.tools.inspect_authorized_fact(heldFact)).rejects.toMatchObject({
        responseCode: 'memory_held',
      });
      // S3: curiosity and turnOnly facts denied by openModelRead guard.
      await expect(ctx.tools.inspect_authorized_fact(curiosityFact)).rejects.toThrow();
      await expect(ctx.tools.inspect_authorized_fact(turnOnlyFact)).rejects.toThrow();

      // S2 + S3: Only scoped + authorized edgeIn returned; edgeUnscoped & edgeCuriosity dropped!
      const edges = await ctx.tools.query_graph([allowedA]);
      expect(edges.map(e => e.edge.id)).toEqual([edgeIn]);
      expect(edges.every(e => ctx.scopeFactIds.includes(e.edge.id))).toBe(true);
      expect(edges.map(e => e.toId)).toEqual([allowedC]);

      expect(() => ctx.tools.attemptWrite('companion.recordBlackboard', {})).toThrow();
      await expect(ctx.tools.invokeTool('save_page', {})).rejects.toMatchObject({
        responseCode: 'readonly_write_denied',
      });

      // S1: Forbidden control fields rejected; limits clamped; per-worker sandbox limit + cost metered.
      await expect(ctx.tools.invokeTool('run_sandbox', {
        language: 'python',
        sourceCode: 'print(1)',
        limits: { timeoutMs: 1_000, memoryMb: 64, maxOutputBytes: 1_024 },
        cases: [],
        allowUnsafeProcessMode: true,
      })).rejects.toMatchObject({ responseCode: 'sandbox_forbidden_field' });

      const sb = await ctx.tools.run_sandbox({
        language: 'python',
        sourceCode: 'print(1)',
        limits: { timeoutMs: 99_999, memoryMb: 9_999, maxOutputBytes: 999_999 },
        cases: [],
      });
      expect(sb).toMatchObject({ ok: true });
      await expect(ctx.tools.run_sandbox({
        language: 'python',
        sourceCode: 'print(2)',
        limits: { timeoutMs: 1_000, memoryMb: 64, maxOutputBytes: 1_024 },
        cases: [],
      })).rejects.toMatchObject({ responseCode: 'sandbox_call_limit_exceeded' });

      return {
        summary: 'inspected',
        witnesses: [factA.ref, { id: outsideB, rev: 1, epoch: '0' as Tick, type: 'content.asset' }],
      };
    },
  });

  try {
    const scope = [allowedA, allowedC, edgeIn, storageOnly, heldFact, curiosityFact, turnOnlyFact, edgeCuriosity];
    // C7: Malformed specs in same batch are isolated without crashing valid specs!
    const out = await runtime.dispatch_workers([
      null as unknown as WorkerDispatchSpec,
      makeSpec({ trackId: 'bad-ulid', scope_fact_ids: ['not-a-ulid' as FactId] }),
      makeSpec({ trackId: 'bad-tool', scope_fact_ids: [allowedA], allowed_tools: ['save_page'] }),
      makeSpec({
        workerId: 'w-blind',
        trackId: 't-blind',
        scope_fact_ids: scope,
        context_mode: 'blind',
        shared_brief: 'UPSTREAM_BIAS_BRIEF',
        upstream_conclusions: ['UPSTREAM_BIAS_CONCLUSION'],
      }),
      makeSpec({
        workerId: 'w-shared',
        trackId: 't-shared',
        scope_fact_ids: scope,
        context_mode: 'shared_brief',
        shared_brief: 'AUTHORIZED_BRIEF',
      }),
    ]);
    expect(out.rejected.map(r => r.reason)).toEqual(['invalid_spec', 'invalid_scope_fact_id', 'tool_not_allowed']);
    expect(out.admitted).toHaveLength(2);
    expect(await runtime.waitForAllSettled(2_000)).toBe(true);

    // S1: Clamped limits verified.
    expect(seenSandboxReqs[0]).toMatchObject({
      limits: { timeoutMs: 5_000, memoryMb: 256, maxOutputBytes: 16_384 },
    });

    const blindCtx = seenContexts.find(c => c.mode === 'blind')!;
    expect(blindCtx.raw).not.toContain('UPSTREAM_BIAS_BRIEF');
    expect(blindCtx.raw).not.toContain('UPSTREAM_BIAS_CONCLUSION');
    expect(seenContexts.find(c => c.mode === 'shared_brief')!.raw).toContain('AUTHORIZED_BRIEF');

    const reports = await runtime.inspect_worker_reports(['w-blind']);
    expect(Object.isFrozen(reports[0])).toBe(true);
    expect(Object.isFrozen(reports[0]!.witnesses)).toBe(true);
    expect(reports[0]!.writeViolations).toHaveLength(2);
    expect(reports[0]!.spentMicros).toBe(15);
    // S3: observedWitnesses includes edgeIn + endpoints allowedA & allowedC.
    expect(reports[0]!.witnesses.map(w => w.id).sort()).toEqual([allowedA, allowedC, edgeIn].sort());
    expect(reports[0]!.rejectedWitnessIds).toContain(outsideB);

    const afterCount = (await studioHost(db).snapshot(tx => listLiveFactRows(tx, { limit: 100 }))).length;
    expect(afterCount).toBe(beforeCount);

    // S4: Revoking allowedA invalidates both allowedA AND edgeIn (transitive endpoint dependency)!
    await mutateFactAccess(db, allowedA, { purpose: STORAGE, bumpEpoch: true });
    const rechecked = await runtime.inspect_worker_reports(['w-blind']);
    expect(rechecked[0]!.rejectedWitnessIds).toEqual(expect.arrayContaining([allowedA, edgeIn]));
    expect(rechecked[0]!.witnesses.map(w => w.id)).toEqual([allowedC]);

    // S4: Cyclic dependencies fail closed; revoking transitive basis root rejects leaf witness.
    await studioHost(db).snapshot(async tx => {
      const cycRes = await verifyWitnessClosure(
        tx, [cycA], [{ id: cycA, rev: 1, epoch: '0' as Tick, type: 'content.asset' }], () => true,
      );
      expect(cycRes.verified).toHaveLength(0);
      expect(cycRes.rejected).toEqual([cycA]);

      const okLeaf = await verifyWitnessClosure(
        tx, [depLeaf], [{ id: depLeaf, rev: 1, epoch: '0' as Tick, type: 'content.asset' }], () => true,
      );
      expect(okLeaf.verified).toHaveLength(1);
      expect(okLeaf.closureIds).toEqual(expect.arrayContaining([depLeaf, depRoot]));
    });
    await mutateFactAccess(db, depRoot, { purpose: STORAGE, bumpEpoch: true });
    await studioHost(db).snapshot(async tx => {
      const badLeaf = await verifyWitnessClosure(
        tx, [depLeaf], [{ id: depLeaf, rev: 1, epoch: '0' as Tick, type: 'content.asset' }], () => true,
      );
      expect(badLeaf.verified).toHaveLength(0);
      expect(badLeaf.rejected).toEqual([depLeaf]);
    });
  } finally {
    await runtime.dispose();
  }
});

studioPgTest('Wave D3 树形微美元、S9 受管计费防 0 逃逸、C1/C2 并发互斥与 C6 顺序基线', async db => {
  const [activity, companion] = await loadStudioTestModules('activity', 'companion');
  await openResearch(db, activity, companion).configure({
    revision: 0,
    enabled: true,
    requestId: 'd3-budget-cfg',
    dailyBudgetUsd: 0.01,
    confirmPaidResearch: true,
  });
  const f1 = idOf('pool', 'f1');
  const fOther = idOf('pool', 'f-other');
  await seedTx(db, async (tx, tick) => {
    await seedStudioFact(tx, tick, f1, 'content.asset', { kind: 'concept', title: 'P' }, GRANT);
    await seedStudioFact(tx, tick, fOther, 'content.asset', { kind: 'concept', title: 'O' }, GRANT);
  });

  // C1: Invalid admission config rejected.
  expect(() =>
    openWorkerPrimitivesRuntime({
      db,
      parentBudgetMicros: 100,
      maxConcurrency: Number.NaN,
      executor: async () => ({ summary: 'x' }),
    }),
  ).toThrow();

  // C2: Bounded snapshot gate never deadlocks on aborted waiter & keeps strict single concurrency.
  const gate = createBoundedSnapshotGate();
  let concurrent = 0;
  let peak = 0;
  const unlock1 = await gate.acquire();
  concurrent += 1;
  peak = Math.max(peak, concurrent);
  const abortW2 = new AbortController();
  const w2 = gate.acquire(abortW2.signal).catch(e => e);
  const w3 = gate.acquire().then(u => {
    concurrent += 1;
    peak = Math.max(peak, concurrent);
    concurrent -= 1;
    u();
    return 'w3_ok';
  });
  concurrent -= 1;
  unlock1();
  abortW2.abort(new Error('cancel_after_handoff'));
  await w2;
  expect(await w3).toBe('w3_ok');
  expect(peak).toBe(1);

  // Pure 3-pool admission checks.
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
    'exploratory', 'high_priority', 'high_priority', 'long_horizon_prep',
  ]);
  const zeroed = admitThreePoolBatch(
    [unwrap(mk('e0', 'exploratory', 'b1')), unwrap(mk('p0', 'long_horizon_prep', 'b2'))],
    [],
    { maxConcurrency: 4, maxPerRootBasis: 2, poolFloors: floors, exploratoryEnabled: false },
  );
  expect(zeroed.admitted.map(s => s.workerId)).toEqual(['p0']);

  // C1 + S9 + C6: Serialized concurrent dispatch, once-only parent reserve, host callModel pricing & C6 reset.
  let reserveCalls = 0;
  const facultyReserve = openFacultyBudget(db, 0).reserve;
  const runtime = openWorkerPrimitivesRuntime({
    db,
    parentBudgetMicros: 1_000,
    maxConcurrency: 2,
    maxPerRootBasis: 1,
    modelRate: { inputPerMillion: 1, outputPerMillion: 2 },
    callModel: async req => {
      if (req.prompt === 'fake-zero') return { output: 'bad', localZeroCost: true };
      return { output: { answer: 42 }, usage: { inputTokens: 10, outputTokens: 20 } };
    },
    reserveParentSpend: async (m, local) => {
      reserveCalls += 1;
      await facultyReserve(m, local);
    },
    executor: async ctx => {
      // S9: 0-price self-report & spoofed localZeroCost receipt rejected!
      expect(() => ctx.budget.chargeModelCall(0)).toThrow();
      expect(() => ctx.budget.chargeModelCall(Number.NaN)).toThrow();
      await expect(ctx.callModel({ prompt: 'fake-zero', maxTokens: 10 })).rejects.toMatchObject({
        responseCode: 'unpriced_model_call',
      });
      const out = await ctx.callModel({ prompt: 'solve', maxTokens: 20 });
      expect(out).toEqual({ answer: 42 });
      const opened = await ctx.tools.inspect_authorized_fact(f1);
      return { summary: 'bounded', witnesses: [opened.ref] };
    },
  });
  try {
    // Concurrent dispatches obey maxConcurrency=2 & reserveParentSpend once-only.
    const [d1, d2] = await Promise.all([
      runtime.dispatch_workers([
        makeSpec({ workerId: 'c1-a', trackId: 't1', rootBasis: 'b1', scope_fact_ids: [f1], budget_micros: 400 }),
        makeSpec({ workerId: 'c1-b', trackId: 't2', rootBasis: 'b2', scope_fact_ids: [f1], budget_micros: 400 }),
      ]),
      runtime.dispatch_workers([
        makeSpec({ workerId: 'c1-c', trackId: 't3', rootBasis: 'b3', scope_fact_ids: [f1], budget_micros: 100 }),
      ]),
    ]);
    expect(d1.admitted.length + d2.admitted.length).toBeLessThanOrEqual(2);
    expect(reserveCalls).toBe(1);
    await runtime.waitForAllSettled(2_000);
    expect(runtime.treeBaselineAuthTick()).toBeNull();

    // C6: Unrelated auth tick bump while idle does not falsely abort next sequential dispatch!
    await mutateFactAccess(db, fOther, { purpose: STORAGE, bumpEpoch: true });
    const seq = await runtime.dispatch_workers([
      makeSpec({ workerId: 'c6-next', trackId: 't6', rootBasis: 'b6', scope_fact_ids: [f1], budget_micros: 350 }),
    ]);
    expect(seq.admitted).toHaveLength(1);
    await runtime.waitForAllSettled(2_000);
    const [rep] = await runtime.inspect_worker_reports(['c6-next']);
    expect(rep).toMatchObject({ status: 'completed', modelCallsUsed: 2 });
    expect(rep!.spentMicros).toBeGreaterThan(0);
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
    const fDep = idOf('abort-dep', trigger);
    await seedTx(db, async (tx, tick) => {
      await seedStudioFact(tx, tick, fDep, 'content.asset', { kind: 'concept', title: `dep-${trigger}` }, GRANT);
      await seedStudioFact(
        tx, tick, f1, 'content.asset', { kind: 'concept', title: trigger, basis: [{ id: fDep, rev: 1 }] }, GRANT,
      );
    });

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
        await new Promise<void>(resolve =>
          ctx.signal.addEventListener('abort', () => resolve(), { once: true }),
        );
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
      // S4: Revoke transitive dependency fDep (not directly in scope_fact_ids) to prove full-closure barrier!
      if (trigger === 'revoke') await mutateFactAccess(db, fDep, { purpose: STORAGE, bumpEpoch: true });
      else if (trigger === 'memoryHold') {
        await seedTx(db, (tx, tick) =>
          seedStudioFact(
            tx, tick, idOf('hold', trigger), 'companion.memoryHold', { target: f1, held: true }, STORAGE,
          ),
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

studioPgTest('Wave D3 S6/S7/S8/S10/C8/C9 撤回单调性、抢占回滚、延迟账单与不丢报告', async db => {
  const [companion] = await loadStudioTestModules('companion');
  const care = openCarePause(db, companion);
  const src = idOf('cons', 'source');
  const conceptA = idOf('cons', 'concept-a');
  const conceptB = idOf('cons', 'concept-b');
  const conceptC = idOf('cons', 'concept-c');
  const nowMs = Date.now();
  await seedTx(db, async (tx, tick) => {
    await seedStudioFact(tx, tick, src, 'content.asset', { kind: 'concept', title: 'S' }, GRANT);
    await seedStudioFact(tx, tick, conceptA, 'content.asset', { kind: 'concept', title: 'CA' }, GRANT);
    await seedStudioFact(tx, tick, conceptB, 'content.asset', { kind: 'concept', title: 'CB' }, GRANT);
    await seedStudioFact(tx, tick, conceptC, 'content.asset', { kind: 'concept', title: 'CC' }, GRANT);
  });

  // C8: Unit verification of strict finding metadata validation & progressVerified enforcement.
  const wSrc = { id: src, rev: 1, epoch: '0' as Tick, type: 'content.asset' };
  const wA = { id: conceptA, rev: 1, epoch: '0' as Tick, type: 'content.asset' };
  const wB = { id: conceptB, rev: 1, epoch: '0' as Tick, type: 'content.asset' };
  const reports: StructuredWorkerReport[] = [
    {
      workerId: 'w1', trackId: 'tr1', rootBasis: 'b1', pool: 'high_priority', context_mode: 'shared_brief',
      scopeFactIds: [src, conceptA], verifiedClosureIds: [src, conceptA],
      status: 'completed', summary: '线索一', verdict: 'supported', progressVerified: true,
      witnesses: [wA, wSrc], rejectedWitnessIds: [],
      findings: [
        { sourceId: src, chapterId: 'ch-3', conceptIds: [conceptA], title: '第三章易错', summary: '符号漏判' },
        // Forged targetRev & unscoped sourceId must be rejected by C8.
        { targetFactId: conceptA, targetRev: 99, summary: '伪造版本' },
        { sourceId: conceptC, chapterId: 'ch-x', summary: '伪造来源' },
      ],
      reservedMicros: 200, spentMicros: 80, releasedMicros: 120, modelCallsUsed: 1, writeViolations: [],
      startedAtMs: nowMs, finishedAtMs: nowMs,
    },
    {
      workerId: 'w2', trackId: 'tr2', rootBasis: 'b2', pool: 'long_horizon_prep', context_mode: 'shared_brief',
      scopeFactIds: [src, conceptA], verifiedClosureIds: [src, conceptA],
      status: 'completed', summary: '线索二', verdict: 'supported', progressVerified: true,
      witnesses: [wA, wSrc], rejectedWitnessIds: [],
      findings: [{ sourceId: src, chapterId: 'ch-3', conceptIds: [conceptA], summary: '边界条件遗漏' }],
      reservedMicros: 200, spentMicros: 70, releasedMicros: 130, modelCallsUsed: 1, writeViolations: [],
      startedAtMs: nowMs, finishedAtMs: nowMs,
    },
    {
      workerId: 'w-unverified', trackId: 'tr-u', rootBasis: 'bu', pool: 'exploratory', context_mode: 'shared_brief',
      scopeFactIds: [conceptC], verifiedClosureIds: [conceptC],
      status: 'completed', summary: '未验进展', verdict: 'supported', progressVerified: false,
      witnesses: [{ id: conceptC, rev: 1, epoch: '0' as Tick, type: 'content.asset' }], rejectedWitnessIds: [],
      findings: [{ targetFactId: conceptC, summary: '不得产出卡片' }],
      reservedMicros: 100, spentMicros: 20, releasedMicros: 80, modelCallsUsed: 1, writeViolations: [],
      startedAtMs: nowMs, finishedAtMs: nowMs,
    },
    {
      workerId: 'w3', trackId: 'tr3', rootBasis: 'b3', pool: 'exploratory', context_mode: 'shared_brief',
      scopeFactIds: [src, conceptB], verifiedClosureIds: [src, conceptB],
      status: 'completed', summary: '疑似假阳性', verdict: 'supported', progressVerified: true,
      witnesses: [wB, wSrc], rejectedWitnessIds: [],
      findings: [{ sourceId: src, chapterId: 'ch-9', conceptIds: [conceptB], summary: '假阳性结论' }],
      reservedMicros: 200, spentMicros: 60, releasedMicros: 140, modelCallsUsed: 1, writeViolations: [],
      startedAtMs: nowMs, finishedAtMs: nowMs,
    },
    {
      workerId: 'w4-blind', trackId: 'tr3', rootBasis: 'b3', pool: 'high_priority', context_mode: 'blind',
      scopeFactIds: [src, conceptB], verifiedClosureIds: [src, conceptB],
      status: 'completed', summary: '盲审反证', verdict: 'refuted', progressVerified: true,
      witnesses: [wB, wSrc], rejectedWitnessIds: [],
      findings: [{ sourceId: src, chapterId: 'ch-9', conceptIds: [conceptB], summary: '反证', verdict: 'refuted' }],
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

  // S10: Real stop wait + unsettled conservative hold + late actual bill update.
  const lateCommitRef: { commit?: (actual: number) => void } = {};
  const startedLate = Promise.withResolvers<void>();
  const s10Rt = openWorkerPrimitivesRuntime({
    db,
    parentBudgetMicros: 500,
    cancelForceTimeoutMs: 250,
    executor: async ctx => {
      const handle = ctx.budget.beginPaidCall(150);
      lateCommitRef.commit = handle.commit;
      startedLate.resolve();
      await new Promise<void>(resolve =>
        ctx.signal.addEventListener('abort', () => setTimeout(resolve, 45), { once: true }),
      );
      return { summary: 'slow-stop' };
    },
  });
  try {
    await s10Rt.dispatch_workers([
      makeSpec({ workerId: 'w-late', trackId: 't-late', scope_fact_ids: [conceptA], budget_micros: 300 }),
    ]);
    await startedLate.promise;
    const [receipt] = await s10Rt.cancel_workers(['w-late'], 'stop');
    // Waited for actual 45ms stop, did NOT release unsettled reserve prematurely.
    expect(receipt!.abortLatencyMs!).toBeGreaterThanOrEqual(35);
    expect(receipt!.releasedMicros).toBe(0);
    expect(s10Rt.budgetSnapshot().remainingMicros).toBe(200);
    // Late actual bill (180 > 150 estimated) reconciles accurately instead of being dropped!
    lateCommitRef.commit!(180);
    expect(s10Rt.budgetSnapshot().settledSpentMicros).toBe(180);
    expect(s10Rt.budgetSnapshot().remainingMicros).toBe(320);
  } finally {
    await s10Rt.dispose();
  }

  // End-to-end S6 + S7 + S8 + C9 orchestrator checks.
  const preemption = createLanePreemptionController();
  let mode:
    | 'dispatch_pair'
    | 'pause_in_decide'
    | 'harvest'
    | 'dispatch_again'
    | 'dispatch_b'
    | 'dispatch_c'
    | 'serial_check'
    | 'hang_decide' = 'dispatch_pair';
  let activeDecides = 0;
  let peakDecides = 0;
  const decideEntered = Promise.withResolvers<void>();
  const orch = openThinBrainOrchestrator({
    db,
    modules: [companion],
    parentBudgetMicros: 2_000,
    preemption,
    now: () => nowMs,
    workerExecutor: async ctx => {
      const targetId = ctx.scopeFactIds[1] ?? ctx.scopeFactIds[0]!;
      const openedSrc = await ctx.tools.inspect_authorized_fact(ctx.scopeFactIds[0]!);
      const openedTarget = await ctx.tools.inspect_authorized_fact(targetId);
      const ch = targetId === conceptC ? 'ch-c' : targetId === conceptB ? 'ch-b' : 'ch-3';
      return {
        summary: 'ok',
        verdict: 'supported',
        progressVerified: true,
        witnesses: [openedTarget.ref, openedSrc.ref],
        findings: [{
          sourceId: openedSrc.ref.id,
          chapterId: ch,
          conceptIds: [targetId],
          title: '提醒',
          summary: ctx.goal,
        }],
      };
    },
    decide: async ({ tools }) => {
      activeDecides += 1;
      peakDecides = Math.max(peakDecides, activeDecides);
      try {
        if (mode === 'dispatch_pair') {
          await tools.dispatch_workers([
            makeSpec({ trackId: 'c1', rootBasis: 'b1', scope_fact_ids: [src, conceptA], goal: '要点甲' }),
            makeSpec({ trackId: 'c2', rootBasis: 'b2', scope_fact_ids: [src, conceptA], goal: '要点乙' }),
          ]);
        } else if (mode === 'pause_in_decide') {
          // C9: Pause AFTER reports were peeked in runTick, forcing lockedTx block without ack!
          await care.pause('d3-c9-mid-tick');
        } else if (mode === 'dispatch_again') {
          await tools.dispatch_workers([
            makeSpec({ trackId: 'c3', rootBasis: 'b3', scope_fact_ids: [src, conceptA], goal: '试图复活' }),
          ]);
        } else if (mode === 'dispatch_b') {
          await tools.dispatch_workers([
            makeSpec({ trackId: 'cb', rootBasis: 'bb', scope_fact_ids: [src, conceptB], goal: '新卡B' }),
          ]);
        } else if (mode === 'dispatch_c') {
          await tools.dispatch_workers([
            makeSpec({ trackId: 'cc', rootBasis: 'bc', scope_fact_ids: [src, conceptC], goal: '新卡C' }),
          ]);
        } else if (mode === 'serial_check') {
          await new Promise(resolve => setTimeout(resolve, 25));
        } else if (mode === 'hang_decide') {
          decideEntered.resolve();
          await new Promise(() => undefined);
        }
        return { continueTick: false };
      } finally {
        activeDecides -= 1;
      }
    },
  });
  try {
    // C9: Single-flight serial lock ensures concurrent runTick calls never overlap.
    mode = 'serial_check';
    await Promise.all([orch.runTick({ tickId: 'ser-1' }), orch.runTick({ tickId: 'ser-2' })]);
    expect(peakDecides).toBe(1);

    mode = 'dispatch_pair';
    await orch.runTick({ tickId: 'cons-1' });
    expect(await orch.workers.waitForAllSettled(2_000)).toBe(true);

    // S4 + C9: Mid-tick carePause blocks lockedTx WITHOUT draining peeked reports; resume commits them!
    mode = 'pause_in_decide';
    const pausedTick = await orch.runTick({ tickId: 'cons-paused' });
    expect(pausedTick.status).toBe('blocked');
    expect(await orch.readLearnerCards()).toHaveLength(0);
    await care.resume();

    mode = 'harvest';
    const t2 = await orch.runTick({ tickId: 'cons-2' });
    expect(t2.consolidatedCards).toHaveLength(1);
    const visibleJson = JSON.stringify(t2.consolidatedCards[0]);
    for (const leaked of ['trackId', 'workerId', 'mlScore', 'blind', 'witnesses', 'researchInquiry']) {
      expect(visibleJson).not.toContain(leaked);
    }

    // S8 (part 1): Request mastery withdraws card A; subsequent same-group report NEVER resurrects it!
    const t3 = await orch.runTick({ tickId: 'cons-3', masteredConceptIds: [conceptA] });
    expect(t3.withdrawnCardIds).toHaveLength(1);
    expect(t3.consolidatedCards).toHaveLength(0);
    mode = 'dispatch_again';
    await orch.runTick({ tickId: 'cons-4a' });
    expect(await orch.workers.waitForAllSettled(2_000)).toBe(true);
    mode = 'harvest';
    const t4 = await orch.runTick({ tickId: 'cons-4b' });
    expect(t4.consolidatedCards).toHaveLength(0);
    expect(await orch.readLearnerCards()).toHaveLength(0);

    // S8 (part 2): Structured mastery fact withdraws card B automatically without masteredConceptIds!
    mode = 'dispatch_b';
    await orch.runTick({ tickId: 'cons-b1' });
    expect(await orch.workers.waitForAllSettled(2_000)).toBe(true);
    mode = 'harvest';
    const tb = await orch.runTick({ tickId: 'cons-b2' });
    expect(tb.consolidatedCards).toHaveLength(1);
    await seedTx(db, (tx, tick) =>
      seedStudioFact(tx, tick, idOf('cons', 'self-eval-b'), workbookSelfEvaluationType, {
        paperId: conceptB,
        attemptId: idOf('cons', 'att-b'),
        itemId: 'q1',
        verdict: 'mastered',
        attemptRef: { id: idOf('cons', 'att-b'), rev: 1, accessEpoch: '0' },
        recordedAt: new Date(nowMs).toISOString(),
      }, GRANT),
    );
    const tbDone = await orch.runTick({ tickId: 'cons-b3' });
    expect(tbDone.withdrawnCardIds).toHaveLength(1);
    expect(tbDone.consolidatedCards).toHaveLength(0);
    expect(await orch.readLearnerCards()).toHaveLength(0);

    // S6: Produce card C, revoke conceptC -> silently withdrawn (withdrawn_revoked), then erase cleanly.
    mode = 'dispatch_c';
    await orch.runTick({ tickId: 'cons-5a' });
    expect(await orch.workers.waitForAllSettled(2_000)).toBe(true);
    mode = 'harvest';
    const t5 = await orch.runTick({ tickId: 'cons-5b' });
    expect(t5.consolidatedCards).toHaveLength(1);

    await mutateFactAccess(db, conceptC, { purpose: STORAGE, bumpEpoch: true });
    expect(await orch.readLearnerCards()).toHaveLength(0);
    const t6 = await orch.runTick({ tickId: 'cons-6' });
    expect(t6.consolidatedCards).toHaveLength(0);
    expect(t6.withdrawnCardIds).toHaveLength(1);

    await eraseOriginal(
      db,
      { learner: studioLearner },
      { actor: 'learner', confirmed: true, requestId: commandId(stableId('erase-c')), root: conceptC, expectedRev: 1 },
      async () => ({ ids: [conceptC], commandTypes: [] }),
      async () => undefined,
    );
    expect(await orch.readLearnerCards()).toHaveLength(0);
    const t7 = await orch.runTick({ tickId: 'cons-7' });
    expect(t7.status).toBe('yielded');
    expect(t7.consolidatedCards).toHaveLength(0);

    // S7: Foreground preemption aborts hung decide in <200ms!
    mode = 'hang_decide';
    const hungTick = orch.runTick({ tickId: 'cons-preempt' });
    await decideEntered.promise;
    const pStart = performance.now();
    const releaseFg = preemption.beginInteractive();
    const preemptOut = await hungTick;
    expect(performance.now() - pStart).toBeLessThan(200);
    expect(preemptOut.status).toBe('aborted');
    releaseFg();
  } finally {
    await orch.dispose();
  }
});

studioPgTest('Wave D3 R2 终极收口：Sec-1/2/3 与 Code-1/2 回归', async db => {
  const fSec2 = idOf('r2', 'sec2');
  const fSec3 = idOf('r2', 'sec3');
  const fDrift = idOf('r2', 'drift');
  const fIc = idOf('r2', 'ic');
  const fMiscA = idOf('r2', 'misc-a');
  const fMiscB = idOf('r2', 'misc-b');
  const nowMs = Date.now();
  await seedTx(db, async (tx, tick) => {
    for (const [id, title] of [
      [fSec2, 'S2'], [fSec3, 'S3'], [fDrift, 'DRIFT'], [fIc, 'IC'], [fMiscA, 'MA'], [fMiscB, 'MB'],
    ] as const) {
      await seedStudioFact(tx, tick, id, 'content.asset', { kind: 'concept', title }, GRANT);
    }
  });

  // Sec-1: Production empty image with object sandbox.image MUST fail closed; locked env image cannot be overridden.
  const spoofSandbox = {
    mode: 'container' as const,
    image: 'attacker/evil:latest',
    run: async () => ({ ok: true }),
  };
  expect(resolveAdmittedSandbox(spoofSandbox, { NODE_ENV: 'production' })).toBeUndefined();
  const lockedSb = resolveAdmittedSandbox(spoofSandbox, {
    NODE_ENV: 'production',
    MANGEKYO_CODE_SANDBOX_IMAGE: 'mangekyo/locked:v1',
  });
  expect(lockedSb).toMatchObject({ mode: 'container', image: 'mangekyo/locked:v1' });
  const prodRt = openWorkerPrimitivesRuntime({
    db,
    parentBudgetMicros: 200,
    sandboxEnv: { NODE_ENV: 'production' },
    sandbox: spoofSandbox,
    executor: async ctx => {
      await expect(ctx.tools.run_sandbox({
        language: 'python',
        sourceCode: 'print(1)',
        limits: { timeoutMs: 1_000, memoryMb: 64, maxOutputBytes: 1_024 },
        cases: [],
      })).rejects.toMatchObject({ responseCode: 'sandbox_unavailable' });
      return { summary: 'denied' };
    },
  });
  try {
    await prodRt.dispatch_workers([makeSpec({ trackId: 'r2-s1', scope_fact_ids: [fSec2] })]);
    expect(await prodRt.waitForAllSettled(2_000)).toBe(true);
  } finally {
    await prodRt.dispose();
  }

  // Code-2: misconceptionKey validated (<=64, non-empty, no control chars) and scoped per target/source.
  const wA = { id: fMiscA, rev: 1, epoch: '0' as Tick, type: 'content.asset' };
  const wB = { id: fMiscB, rev: 1, epoch: '0' as Tick, type: 'content.asset' };
  const mkRep = (
    id: string,
    mode: 'shared_brief' | 'blind',
    w: typeof wA,
    findings: StructuredWorkerReport['findings'],
    verdict: StructuredWorkerReport['verdict'] = 'supported',
  ): StructuredWorkerReport => ({
    workerId: id, trackId: id, rootBasis: id, pool: 'high_priority', context_mode: mode,
    scopeFactIds: [w.id], verifiedClosureIds: [w.id], status: 'completed', summary: id,
    verdict, progressVerified: true, witnesses: [w], rejectedWitnessIds: [], findings,
    reservedMicros: 100, spentMicros: 20, releasedMicros: 80, modelCallsUsed: 1,
    writeViolations: [], startedAtMs: nowMs, finishedAtMs: nowMs,
  });
  const scopedCards = consolidateWorkerReports([
    mkRep('m-a', 'shared_brief', wA, [
      { targetFactId: fMiscA, misconceptionKey: 'sign-err', summary: 'A符号错', conceptIds: [fMiscA] },
      { targetFactId: fMiscA, misconceptionKey: 'bad\x00key', summary: '控制字符应拒' },
      { targetFactId: fMiscA, misconceptionKey: 'bad\nkey', summary: '换行应拒' },
      { targetFactId: fMiscA, misconceptionKey: 'k'.repeat(65), summary: '超长应拒' },
      { targetFactId: fMiscA, misconceptionKey: '   ', summary: '空白应拒' },
    ]),
    mkRep('m-b', 'shared_brief', wB, [
      { targetFactId: fMiscB, misconceptionKey: 'sign-err', summary: 'B符号错', conceptIds: [fMiscB] },
    ]),
    mkRep('m-b-refute', 'blind', wB, [
      { targetFactId: fMiscB, misconceptionKey: 'sign-err', summary: 'B反证', verdict: 'refuted' },
    ], 'refuted'),
  ], nowMs);
  expect(scopedCards).toHaveLength(1);
  expect(scopedCards[0]!.groupKey).toBe(`misconception:${fMiscA}:sign-err`);
  expect(scopedCards[0]!.summary).toBe('A符号错');
  // Unrefuted different scopes sharing same misconceptionKey stay separate (never cross-merged).
  const distinctCards = consolidateWorkerReports([
    mkRep('m-a2', 'shared_brief', wA, [{ targetFactId: fMiscA, misconceptionKey: 'sign-err', summary: 'A' }]),
    mkRep('m-b2', 'shared_brief', wB, [{ targetFactId: fMiscB, misconceptionKey: 'sign-err', summary: 'B' }]),
  ], nowMs);
  expect(distinctCards).toHaveLength(2);

  // Sec-3, Sec-2, Code-1 end-to-end orchestrator checks.
  let mode: 's3_dispatch' | 's3_harvest' | 'drift_dispatch' | 'drift_commit'
    | 's2_dispatch' | 's2_harvest' | 's2_mixed_drift' | 'ic_dispatch' | 'harvest' = 's3_dispatch';
  let seenBoardJson = '';
  let preSec2Tick: Tick = '0' as Tick;

  const orch = openThinBrainOrchestrator({
    db,
    parentBudgetMicros: 2_000,
    now: () => nowMs,
    workerExecutor: async ctx => {
      const target = ctx.scopeFactIds[0]!;
      const opened = await ctx.tools.inspect_authorized_fact(target);
      const secret = target === fSec3 ? 'SECRET_S3_TEXT' : target === fDrift ? 'SECRET_DRIFT_TEXT' : 'OK_SUMMARY';
      return {
        summary: secret,
        verdict: 'supported',
        progressVerified: true,
        witnesses: [opened.ref],
        findings: [{ targetFactId: target, conceptIds: [target], title: secret, summary: `${secret}_FINDING` }],
      };
    },
    decide: async ({ board, tools }) => {
      if (mode === 's3_dispatch') {
        await tools.dispatch_workers([
          makeSpec({ workerId: 'w-s3', trackId: 'tr-s3', scope_fact_ids: [fSec3] }),
        ]);
      } else if (mode === 's3_harvest') {
        seenBoardJson = JSON.stringify(board);
      } else if (mode === 'drift_dispatch') {
        await tools.dispatch_workers([
          makeSpec({ workerId: 'w-drift', trackId: 'tr-drift', scope_fact_ids: [fDrift] }),
        ]);
      } else if (mode === 'drift_commit') {
        await seedTx(db, (tx, tick) =>
          seedStudioFact(
            tx, tick, idOf('r2', 'hold-drift'), 'companion.memoryHold', { target: fDrift, held: true }, STORAGE,
          ),
        );
      } else if (mode === 's2_dispatch') {
        await tools.dispatch_workers([
          makeSpec({ workerId: 'w-s2', trackId: 'tr-s2', scope_fact_ids: [fSec2] }),
        ]);
      } else if (mode === 's2_mixed_drift') {
        await seedTx(db, (tx, tick) =>
          seedStudioFact(
            tx, tick, idOf('r2', 'hold-sec2'), 'companion.memoryHold', { target: fSec2, held: true }, STORAGE,
          ),
        );
        await db.query(
          `SELECT shadow_record(id, shadow_build, auth_changed_tick, 'coverage', 'history', 'gap',
             auth_changed_tick::text) FROM learners WHERE id=$1`,
          [studioLearner],
        );
        return {
          continueTick: false,
          trackUpdates: [{
            trackId: 'tr-s2-rollback', rootBasis: 'rb', expectedVersion: 0, summaryLines: ['must-rollback'],
          }],
        };
      } else if (mode === 'ic_dispatch') {
        await tools.dispatch_workers([
          makeSpec({ workerId: 'w-ic', trackId: 'tr-ic', scope_fact_ids: [fIc] }),
        ]);
      }
      return { continueTick: false };
    },
  });

  try {
    // Sec-3 (part 1): Revoking witness clears summary & findings in inspect_worker_reports, board & ledger.
    await orch.runTick({ tickId: 'r2-s3-1' });
    expect(await orch.workers.waitForAllSettled(2_000)).toBe(true);
    await mutateFactAccess(db, fSec3, { purpose: STORAGE, bumpEpoch: true });
    const [redacted] = await orch.workers.inspect_worker_reports(['w-s3']);
    expect(redacted!.summary).toBe('revoked');
    expect(redacted!.findings).toEqual([]);
    expect(redacted!.progressVerified).toBe(false);

    mode = 's3_harvest';
    const s3Out = await orch.runTick({ tickId: 'r2-s3-2' });
    expect(seenBoardJson).not.toContain('SECRET_S3_TEXT');
    expect(s3Out.consolidatedCards).toHaveLength(0);
    const trS3 = (await orch.readTrackStates()).find(t => t.trackId === 'tr-s3');
    expect(trS3?.summaryLines).toEqual(['revoked']);

    // Sec-3 (part 2): Mid-tick drift (touchedByDrift) inside lockedTx clears summary & findings.
    mode = 'drift_dispatch';
    await orch.runTick({ tickId: 'r2-drift-1' });
    expect(await orch.workers.waitForAllSettled(2_000)).toBe(true);
    mode = 'drift_commit';
    const driftOut = await orch.runTick({ tickId: 'r2-drift-2' });
    expect(driftOut.consolidatedCards).toHaveLength(0);
    const trDrift = (await orch.readTrackStates()).find(t => t.trackId === 'tr-drift');
    expect(trDrift?.summaryLines).toEqual(['witness_revoked']);

    // Code-1: Real schema-validated activity.interactiveCheck (independent_witnessed + correct) withdraws card.
    mode = 'ic_dispatch';
    await orch.runTick({ tickId: 'r2-ic-1' });
    expect(await orch.workers.waitForAllSettled(2_000)).toBe(true);
    mode = 'harvest';
    const icReady = await orch.runTick({ tickId: 'r2-ic-2' });
    expect(icReady.consolidatedCards).toHaveLength(1);

    const assistedCheck = interactiveCheck({
      checkId: idOf('r2', 'ic-assisted'),
      turnId: idOf('r2', 'turn-assisted'),
      conceptIds: [fIc],
      intent: 'diagnose',
      promptSummary: '提示作答',
      response: { answers: [{ slotId: 'x', path: '', value: { kind: 'text', value: '四' } }] },
      evidenceTier: 'assisted',
      outcome: 'correct',
      occurredAt: new Date(nowMs).toISOString(),
    });
    await seedTx(db, (tx, tick) =>
      seedStudioFact(tx, tick, assistedCheck.checkId, interactiveCheckType, assistedCheck, GRANT),
    );
    const afterAssisted = await orch.runTick({ tickId: 'r2-ic-3' });
    expect(afterAssisted.withdrawnCardIds).toHaveLength(0);
    expect(afterAssisted.consolidatedCards).toHaveLength(1);

    const indepCheck = interactiveCheck({
      checkId: idOf('r2', 'ic-indep'),
      turnId: idOf('r2', 'turn-indep'),
      conceptIds: [fIc],
      intent: 'diagnose',
      promptSummary: '独立见证',
      response: { answers: [{ slotId: 'x', path: '', value: { kind: 'text', value: '四' } }] },
      evidenceTier: 'independent_witnessed',
      outcome: 'correct',
      occurredAt: new Date(nowMs + 10).toISOString(),
    });
    await seedTx(db, (tx, tick) =>
      seedStudioFact(tx, tick, indepCheck.checkId, interactiveCheckType, indepCheck, GRANT),
    );
    const afterIndep = await orch.runTick({ tickId: 'r2-ic-4' });
    expect(afterIndep.withdrawnCardIds).toHaveLength(1);
    expect(afterIndep.consolidatedCards).toHaveLength(0);
    expect(await orch.readLearnerCards()).toHaveLength(0);

    // Sec-2: proveAuthDisjoint returning BOTH facts and selections non-empty MUST roll back!
    mode = 's2_dispatch';
    await orch.runTick({ tickId: 'r2-s2-1' });
    expect(await orch.workers.waitForAllSettled(2_000)).toBe(true);
    mode = 's2_harvest';
    expect((await orch.runTick({ tickId: 'r2-s2-2' })).consolidatedCards).toHaveLength(1);
    preSec2Tick = await studioHost(db).snapshot(tx => readAuthChangedTick(tx));
    mode = 's2_mixed_drift';
    const s2Out = await orch.runTick({ tickId: 'r2-s2-3' });
    expect(s2Out).toMatchObject({ status: 'aborted', reason: 'auth_revoked' });
    const proofCheck = await studioHost(db).snapshot(tx => proveAuthDisjoint(tx, preSec2Tick, [fSec2]));
    expect(proofCheck.disjoint).toBe(false);
    expect(proofCheck.facts).toContain(fSec2);
    expect(proofCheck.selections.length).toBeGreaterThan(0);
    expect((await orch.readTrackStates()).some(t => t.trackId === 'tr-s2-rollback')).toBe(false);
  } finally {
    await orch.dispose();
  }
});

import { expect } from 'vitest';
import {
  factId, listLiveFactRows, proveAuthDisjoint, readAuthChangedTick, type FactId, type Tick,
} from '@mangekyo/kernel/host-api';
import { interactiveCheck, interactiveCheckType } from '@mangekyo/module-activity/views/interactive-check';
import { blackboardEntryType } from '@mangekyo/module-companion/views/research-blackboard';
import { workbookSelfEvaluationType } from '@mangekyo/module-learner/views/workbook-review-values';
import { createLanePreemptionController } from '@mangekyo/temporal';
import {
  conceptAsset, eraseStudioFact, expectNoLeaks, holdSeed, mapIds, mutateFactAccess, seedStudioFacts, studioPgTest,
  type StudioFactSeed,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openFacultyBudget } from '../faculty-budget.ts';
import {
  MAX_SITUATION_BOARD_BYTES, assembleSituationBoard, consolidateWorkerReports,
  openThinBrainOrchestrator, reconcileMasteredPreparations,
} from '../thin-brain-orchestrator.ts';
import {
  admitThreePoolBatch, createBoundedSnapshotGate, openWorkerPrimitivesRuntime, resolveAdmittedSandbox,
  validateWorkerSpec, verifyWitnessClosure, type StructuredWorkerReport, type WorkerDispatchSpec,
} from '../worker-primitives.ts';
import { BG_GRANT as GRANT, enablePaidResearch, STORE_GRANT as STORAGE } from './fixtures/research-pg.ts';

const idOf = (tag: string, key: string): FactId => factId(stableId('wave-d3', tag, key));
const witnessOf = (id: FactId) => ({ id, rev: 1, epoch: '0' as Tick, type: 'content.asset' });
const holdRow = (tag: string, key: string, target: FactId) => holdSeed(idOf(tag, key), target);
const sbReq = (sourceCode = 'print(1)', limits = { timeoutMs: 1_000, memoryMb: 64, maxOutputBytes: 1_024 }) =>
  ({ language: 'python' as const, sourceCode, limits, cases: [] });
const assetRow = (
  id: FactId, title: string, extra?: Record<string, unknown>, purpose: readonly string[] = GRANT,
): StudioFactSeed => [id, 'content.asset', conceptAsset(title, extra), purpose];
const spec = (
  trackId: string, scope_fact_ids: readonly FactId[], extra: Partial<WorkerDispatchSpec> = {},
): WorkerDispatchSpec => ({
  trackId, rootBasis: trackId, scope_fact_ids, pool: 'high_priority', goal: 'verify concept',
  allowed_tools: ['inspect_authorized_fact', 'query_graph', 'run_sandbox'],
  context_mode: 'shared_brief', budget_micros: 200, max_model_calls: 3, ...extra,
});
const report = (
  id: string, nowMs: number, witnesses: StructuredWorkerReport['witnesses'],
  findings: StructuredWorkerReport['findings'], extra: Partial<StructuredWorkerReport> = {},
): StructuredWorkerReport => {
  const scopeFactIds = extra.scopeFactIds ?? witnesses.map(w => w.id);
  return {
    workerId: id, trackId: id, rootBasis: id, pool: 'high_priority', context_mode: 'shared_brief',
    scopeFactIds, verifiedClosureIds: scopeFactIds, status: 'completed', summary: id, verdict: 'supported',
    progressVerified: true, rejectedWitnessIds: [], findings, witnesses,
    reservedMicros: 100, spentMicros: 20, releasedMicros: 80, modelCallsUsed: 1,
    writeViolations: [], startedAtMs: nowMs, finishedAtMs: nowMs, ...extra,
  };
};
type Orch = ReturnType<typeof openThinBrainOrchestrator>;
async function withRuntime<T extends { dispose(): Promise<void> }>(runtime: T, run: (active: T) => Promise<void>) {
  try {
    await run(runtime);
  } finally {
    await runtime.dispose();
  }
}
const pairedWorkers = (id: FactId, first: string, second: string) =>
  [first, second].map((workerId, i) => spec(`t${i + 1}`, [id], {
    workerId, rootBasis: `b${i + 1}`, budget_micros: 400,
  }));
const tickAndWait = async (orch: Orch, tickId: string) => {
  expect(await orch.runTick({ tickId })).toMatchObject({ status: 'yielded' });
  expect(await orch.workers.waitForAllSettled(2_000)).toBe(true);
};

studioPgTest('Wave D3 零队头阻塞、<=5KB 态势板、<=3 轮短脉冲、CAS 与 2 轮无进展退避', async db => {
  const [companion] = await loadStudioTestModules('companion');
  const [fSlow, fFast] = mapIds(['slow-fact', 'fast-fact'], key => idOf('hol', key));
  const nowMs = Date.now();
  await seedStudioFacts(db, [assetRow(fSlow, '慢线'), assetRow(fFast, '快线')]);

  const mkTrack = (trackId: string, rootBasis: string, pool: 'high_priority' | 'long_horizon_prep',
    summaryLines: string[], scopeFactIds: FactId[]) => ({
    trackId, rootBasis, pool, status: 'active' as const, version: 1, summaryLines,
    noProgressStreak: 0, lastAuthTick: '1' as Tick, updatedAtMs: nowMs, scopeFactIds,
  });
  const baseBoard = {
    nowMs, authChangedTick: '1' as Tick, maxConcurrency: 4, maxPerRootBasis: 2,
    exploratoryEnabled: true, inFlight: [], reports: [],
  };
  const trimmed = assembleSituationBoard({
    ...baseBoard, tickId: `tick-${'X'.repeat(8_000)}`,
    campaign: { phase: 'P'.repeat(2_000), allowNewBlindSpots: true, calmShield: false, daysToExam: 10 },
    mlBriefing: {
      digest: '超长摘要'.repeat(120),
      items: Array.from({ length: 12 }, (_, i) => ({ refId: `r-${i}`, signal: 'drift', score: 0.9 })),
    },
    budget: {
      parentMicros: 1000, activeReservedMicros: 200, settledSpentMicros: 100,
      remainingMicros: 700, totalAllocatedMicros: 300,
    },
    tracks: Array.from({ length: 24 }, (_, i) => mkTrack(
      `track-${i}-${'T'.repeat(80)}`, `basis-${i}`, 'long_horizon_prep',
      [`第一行\n换行${'甲'.repeat(120)}`, `第二行${'乙'.repeat(120)}`, '第三行必须裁剪'], [fFast],
    )),
  });
  const countTrimmed = assembleSituationBoard({
    ...baseBoard, tickId: 't-cnt',
    budget: {
      parentMicros: 100, activeReservedMicros: 0, settledSpentMicros: 0,
      remainingMicros: 100, totalAllocatedMicros: 0,
    },
    tracks: Array.from({ length: 17 }, (_, i) => mkTrack(`k${i}`, `b${i}`, 'high_priority', ['ok'], [])),
  });
  for (const result of [trimmed, countTrimmed]) {
    expect(result).toMatchObject({ truncated: true, board: { truncated: true } });
    expect(result.byteLength).toBeLessThanOrEqual(MAX_SITUATION_BOARD_BYTES);
    expect(result.byteLength).toBe(Buffer.byteLength(JSON.stringify(result.board)));
  }
  expect(countTrimmed.board.activeTracks).toHaveLength(16);
  expect(trimmed.board.activeTracks.length).toBeGreaterThan(0);
  for (const track of trimmed.board.activeTracks) expect(track.lines, track.trackId).toHaveLength(2);

  const slowRelease = Promise.withResolvers<void>();
  let slowWorkerId = '';
  let fastWorkerId = '';
  const observedBoardBytes: number[] = [];

  const orch = openThinBrainOrchestrator({
    db, modules: [companion], parentBudgetMicros: 2_000, maxDecisionRounds: 10,
    baseBackoffMs: 60_000, now: () => nowMs,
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
        summary: 'fast verified', verdict: 'supported', progressVerified: true, witnesses: [opened.ref],
        findings: [{ targetFactId: fFast, title: '快线发现', summary: '快线验证通过', conceptIds: [fFast] }],
      };
    },
    decide: async ({ tickId, round, boardBytes, tools }) => {
      observedBoardBytes.push(boardBytes);
      if (tickId === 'tick-1') {
        if (round !== 1) return { continueTick: true };
        const out = await tools.dispatch_workers([
          spec('slow-track', [fSlow], { budget_micros: 600 }),
          spec('fast-track', [fFast], { budget_micros: 400 }),
        ]);
        slowWorkerId = out.admitted.find(w => w.trackId === 'slow-track')!.workerId;
        fastWorkerId = out.admitted.find(w => w.trackId === 'fast-track')!.workerId;
        return {
          continueTick: true,
          trackUpdates: [{
            trackId: 'fast-track', rootBasis: 'fast-track', expectedVersion: 0, summaryLines: ['L1'],
          }],
        };
      }
      if (tickId === 'tick-2') {
        const fast = (await tools.inspect_worker_reports([fastWorkerId])).find(r => r.workerId === fastWorkerId)!;
        const [cancelled] = await tools.cancel_workers([slowWorkerId], 'superseded_by_fast');
        expect([fast, Object.isFrozen(fast), cancelled]).toMatchObject([
          { status: 'completed', progressVerified: true, summary: 'fast verified' }, true,
          { cancelled: true, spentMicros: 50, releasedMicros: 550 },
        ]);
        return {
          continueTick: false,
          publishBlackboardFindings: [
            { workerId: fastWorkerId, summary: '快线收割落盘', witnesses: fast.witnesses },
            { summary: '伪造黑板证据', witnesses: [witnessOf(fSlow)] },
          ],
        };
      }
      if (tickId === 'tick-3') {
        return {
          continueTick: false,
          trackUpdates: ([
            [2, 'v3'], [2, 'stale'], [3, 'v4'],
          ] as const).map(([expectedVersion, line]) => ({
            trackId: 'fast-track', rootBasis: 'fast-track', expectedVersion, summaryLines: [line],
          })),
        };
      }
      if (tickId === 'tick-4c') return { continueTick: false };
      if (tickId === 'tick-5') {
        return {
          continueTick: false,
          trackUpdates: [{
            trackId: 'stall-track', rootBasis: 'stall-track', expectedVersion: 2,
            status: 'active', summaryLines: ['resumed'],
          }],
        };
      }
      await tools.dispatch_workers([spec('stall-track', [fFast])]);
      return { continueTick: false };
    },
  });

  try {
    const t1Start = performance.now();
    const t1 = await orch.runTick({ tickId: 'tick-1' });
    expect([
      performance.now() - t1Start < 1_000, t1, t1.inFlightCount >= 1,
      observedBoardBytes.every(b => b <= MAX_SITUATION_BOARD_BYTES),
    ]).toMatchObject([true, { status: 'yielded', roundsUsed: 3 }, true, true]);

    await orch.workers.waitForAnySettled(2_000);
    expect(orch.workers.inFlight().some(w => w.workerId === slowWorkerId)).toBe(true);

    const t2 = await orch.runTick({ tickId: 'tick-2' });
    const bbRows = await studioHost(db).snapshot(tx =>
      listLiveFactRows(tx, { types: [blackboardEntryType], limit: 10 }),
    );
    expect([
      t2, t2.consolidatedCards.length, orch.workers.budgetSnapshot(),
      bbRows.some(r => (r.data as { ownerRunId?: string }).ownerRunId === 'tick-2'),
      bbRows.some(r => (r.data as { summary?: string }).summary === '伪造黑板证据'),
    ]).toMatchObject([
      { status: 'yielded', inFlightCount: 0, rejectedFindings: 1 }, 1,
      { settledSpentMicros: 100, remainingMicros: 1_900 }, true, false,
    ]);

    const t3 = await orch.runTick({ tickId: 'tick-3' });
    expect([t3.casConflicts, (await orch.readTrackStates()).find(t => t.trackId === 'fast-track')]).toMatchObject([
      ['fast-track'], { version: 4, summaryLines: ['v4'] },
    ]);

    for (const tickId of ['tick-4a', 'tick-4b']) await tickAndWait(orch, tickId);
    await orch.runTick({ tickId: 'tick-4c' });

    await withRuntime(openThinBrainOrchestrator({
      db, parentBudgetMicros: 500, now: () => nowMs,
      workerExecutor: async () => ({ summary: 'unused' }), decide: async () => ({ continueTick: false }),
    }), async fresh => {
      const waitCheck = await fresh.workers.dispatch_workers(
        [spec('stall-track', [fFast])], { waitingTrackIds: new Set(['stall-track']) },
      );
      expect([
        (await fresh.readTrackStates()).find(t => t.trackId === 'stall-track'),
        (await fresh.readLearnerCards()).length, waitCheck.deferred,
      ]).toMatchObject([
        { status: 'WAIT', noProgressStreak: 2, waitUntilMs: nowMs + 60_000 }, 1,
        [{ trackId: 'stall-track', reason: 'track_in_wait_backoff' }],
      ]);
    });

    await orch.runTick({ tickId: 'tick-5' });
    const cleared = (await orch.readTrackStates()).find(t => t.trackId === 'stall-track');
    expect([cleared, cleared?.waitUntilMs]).toMatchObject([{ status: 'active', version: 3 }, undefined]);
  } finally {
    slowRelease.resolve();
    await orch.dispose();
  }
});

async function settledReports(runtime: ReturnType<typeof openWorkerPrimitivesRuntime>, ids: string[]) {
  expect(await runtime.waitForAllSettled(2_000)).toBe(true);
  const reports = await runtime.inspect_worker_reports(ids);
  expect(reports.map(r => r.workerId).sort()).toEqual([...ids].sort());
  for (const report of reports) expect(report.status, report.workerId).toBe('completed');
  return reports;
}

type WorkerOptions = Parameters<typeof openWorkerPrimitivesRuntime>[0];
async function expectSandboxDenied(
  db: WorkerOptions['db'], id: FactId, track: string, sandbox: NonNullable<WorkerOptions['sandbox']>,
) {
  await withRuntime(openWorkerPrimitivesRuntime({
    db, parentBudgetMicros: 200, sandboxEnv: { NODE_ENV: 'production' }, sandbox,
    executor: async ctx => {
      await expect(ctx.tools.run_sandbox(sbReq())).rejects.toMatchObject({ responseCode: 'sandbox_unavailable' });
      return { summary: 'denied' };
    },
  }), async runtime => {
    await runtime.dispatch_workers([spec(track, [id], { workerId: track })]);
    expect(await settledReports(runtime, [track])).toMatchObject([{ summary: 'denied' }]);
  });
}

studioPgTest('Wave D3 只读硬锁、blind 隔离、S1 沙箱准入、S2/S3 图谱权限与 S4 传递闭包', async db => {
  const [
    allowedA, allowedC, outsideB, storageOnly, heldFact, curiosityFact, turnOnlyFact,
    edgeIn, edgeUnscoped, edgeOut, edgeCuriosity, depRoot, depLeaf, cycA, cycB,
  ] = mapIds([
    'a', 'c', 'b', 'storage', 'held', 'curiosity', 'turn-only',
    'edge-in', 'edge-unscoped', 'edge-out', 'edge-curiosity', 'dep-root', 'dep-leaf', 'cyc-a', 'cyc-b',
  ], k => idOf('iso', k));
  const edge = (kind: string, to: FactId) => ({
    kind, from: { sourceUse: { id: allowedA } }, to: { sourceUse: { id: to } },
  });
  await seedStudioFacts(db, [
    assetRow(allowedA, 'A'), assetRow(allowedC, 'C'), assetRow(outsideB, 'OUTSIDE'),
    assetRow(storageOnly, 'STORAGE', undefined, STORAGE), assetRow(heldFact, 'HELD'), holdRow('iso', 'hold', heldFact),
    assetRow(curiosityFact, 'WILD', { curiosityWilderness: true }), assetRow(turnOnlyFact, 'EPHEM', { turnOnly: true }),
    [edgeIn, 'content.knowledgeEdge', edge('prerequisite', allowedC), GRANT],
    [edgeUnscoped, 'content.knowledgeEdge', edge('supports', allowedC), GRANT],
    [edgeOut, 'content.knowledgeEdge', edge('prerequisite', outsideB), GRANT],
    [edgeCuriosity, 'content.knowledgeEdge', edge('prerequisite', curiosityFact), GRANT],
    assetRow(depRoot, 'ROOT'), assetRow(depLeaf, 'LEAF', { basis: [{ id: depRoot, rev: 1 }] }),
    assetRow(cycA, 'CA', { basis: [{ id: cycB }] }), assetRow(cycB, 'CB', { basis: [{ id: cycA }] }),
  ]);

  await expectSandboxDenied(db, allowedA, 'sb-deny', async () => ({ ok: true }));
  const beforeCount = (await studioHost(db).snapshot(tx => listLiveFactRows(tx, { limit: 100 }))).length;
  const seenContexts: { mode: string; raw: string }[] = [];
  const seenSandboxReqs: unknown[] = [];

  await withRuntime(openWorkerPrimitivesRuntime({
    db, parentBudgetMicros: 1_000, sandboxEnv: {}, maxWorkerSandboxCalls: 1, sandboxCallCostMicros: 15,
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
      for (const [fid, code] of [[outsideB, 'scope_fact_denied'], [heldFact, 'memory_held']] as const) {
        await expect(ctx.tools.inspect_authorized_fact(fid)).rejects.toMatchObject({ responseCode: code });
      }
      for (const denied of [storageOnly, curiosityFact, turnOnlyFact]) {
        await expect(ctx.tools.inspect_authorized_fact(denied)).rejects.toThrow();
      }
      const edges = await ctx.tools.query_graph([allowedA]);
      expect([
        edges.map(e => e.edge.id), edges.every(e => ctx.scopeFactIds.includes(e.edge.id)), edges.map(e => e.toId),
      ]).toEqual([[edgeIn], true, [allowedC]]);
      expect(() => ctx.tools.attemptWrite('companion.recordBlackboard', {})).toThrow();
      await expect(ctx.tools.invokeTool('save_page', {}))
        .rejects.toMatchObject({ responseCode: 'readonly_write_denied' });
      await expect(ctx.tools.invokeTool('run_sandbox', { ...sbReq(), allowUnsafeProcessMode: true }))
        .rejects.toMatchObject({ responseCode: 'sandbox_forbidden_field' });
      expect(await ctx.tools.run_sandbox(sbReq('print(1)', {
        timeoutMs: 99_999, memoryMb: 9_999, maxOutputBytes: 999_999,
      }))).toMatchObject({ ok: true });
      await expect(ctx.tools.run_sandbox(sbReq('print(2)'))).rejects.toMatchObject({
        responseCode: 'sandbox_call_limit_exceeded',
      });
      return { summary: 'inspected', witnesses: [factA.ref, witnessOf(outsideB)] };
    },
  }), async runtime => {
    const scope = [allowedA, allowedC, edgeIn, storageOnly, heldFact, curiosityFact, turnOnlyFact, edgeCuriosity];
    const out = await runtime.dispatch_workers([
      null as unknown as WorkerDispatchSpec,
      spec('bad-ulid', ['not-a-ulid' as FactId]),
      spec('bad-tool', [allowedA], { allowed_tools: ['save_page'] }),
      spec('t-blind', scope, {
        workerId: 'w-blind', context_mode: 'blind',
        shared_brief: 'UPSTREAM_BIAS_BRIEF', upstream_conclusions: ['UPSTREAM_BIAS_CONCLUSION'],
      }),
      spec('t-shared', scope, { workerId: 'w-shared', context_mode: 'shared_brief', shared_brief: 'AUTHORIZED_BRIEF' }),
    ]);
    expect(out.rejected.map(r => r.reason)).toEqual(['invalid_spec', 'invalid_scope_fact_id', 'tool_not_allowed']);
    expect(out.admitted).toHaveLength(2);
    const reports = await settledReports(runtime, ['w-blind', 'w-shared']);
    const limits = { timeoutMs: 5_000, memoryMb: 256, maxOutputBytes: 16_384 };
    expect(seenSandboxReqs).toMatchObject([{ limits }, { limits }]);
    expectNoLeaks(seenContexts.find(c => c.mode === 'blind')!.raw, ['UPSTREAM_BIAS_BRIEF', 'UPSTREAM_BIAS_CONCLUSION']);
    expect(seenContexts.find(c => c.mode === 'shared_brief')!.raw).toContain('AUTHORIZED_BRIEF');
    for (const rep of reports) {
      expect(rep, rep.workerId).toMatchObject({
        summary: 'revoked', findings: [], progressVerified: false, spentMicros: 15,
      });
      expect(Object.isFrozen(rep) && Object.isFrozen(rep.witnesses), rep.workerId).toBe(true);
      expect(rep.writeViolations, rep.workerId).toHaveLength(2);
      expect(rep.witnesses.map(w => w.id).sort(), rep.workerId).toEqual([allowedA, allowedC, edgeIn].sort());
      expect(rep.rejectedWitnessIds, rep.workerId).toContain(outsideB);
    }
    expect(await studioHost(db).snapshot(tx => listLiveFactRows(tx, { limit: 100 }))).toHaveLength(beforeCount);

    await mutateFactAccess(db, allowedA, { purpose: STORAGE, bumpEpoch: true });
    const [rechecked] = await runtime.inspect_worker_reports(['w-blind']);
    expect([rechecked!.rejectedWitnessIds, rechecked!.witnesses.map(w => w.id)])
      .toEqual([expect.arrayContaining([allowedA, edgeIn]), [allowedC]]);

    const checkClosure = (target: FactId) => studioHost(db).snapshot(tx =>
      verifyWitnessClosure(tx, [target], [witnessOf(target)], () => true));
    expect(await checkClosure(cycA)).toMatchObject({ verified: [], rejected: [cycA] });
    const okLeaf = await checkClosure(depLeaf);
    expect([okLeaf.verified.length, okLeaf.closureIds]).toEqual([1, expect.arrayContaining([depLeaf, depRoot])]);
    await mutateFactAccess(db, depRoot, { purpose: STORAGE, bumpEpoch: true });
    expect(await checkClosure(depLeaf)).toMatchObject({ verified: [], rejected: [depLeaf] });
  });
});

studioPgTest('Wave D3 树形微美元、S9 受管计费防 0 逃逸、C1/C2 并发互斥与 C6 顺序基线', async db => {
  await enablePaidResearch(db, 'd3-budget-cfg', 0.01);
  const f1 = idOf('pool', 'f1');
  const fOther = idOf('pool', 'f-other');
  await seedStudioFacts(db, [assetRow(f1, 'P'), assetRow(fOther, 'O')]);

  expect(() => openWorkerPrimitivesRuntime({
    db, parentBudgetMicros: 100, maxConcurrency: Number.NaN, executor: async () => ({ summary: 'x' }),
  })).toThrow();

  const gate = createBoundedSnapshotGate();
  let concurrent = 0;
  let peak = 0;
  const unlock1 = await gate.acquire();
  peak = Math.max(peak, ++concurrent);
  const abortW2 = new AbortController();
  const w2 = gate.acquire(abortW2.signal).catch(e => e);
  const w3 = gate.acquire().then(u => {
    peak = Math.max(peak, ++concurrent);
    concurrent -= 1;
    u();
    return 'w3_ok';
  });
  concurrent -= 1;
  unlock1();
  abortW2.abort(new Error('cancel_after_handoff'));
  await w2;
  expect([await w3, peak]).toEqual(['w3_ok', 1]);

  const valid = (id: string, pool: WorkerDispatchSpec['pool'], rootBasis: string) => {
    const r = validateWorkerSpec(spec(id, [f1], { workerId: id, pool, rootBasis }));
    if (!r.ok) throw new Error(r.reason);
    return r.spec;
  };
  const poolOpts = {
    maxConcurrency: 4, maxPerRootBasis: 2,
    poolFloors: { high_priority: 2, long_horizon_prep: 1, exploratory: 1 },
  };
  const contended = admitThreePoolBatch([
    valid('h1', 'high_priority', 'b1'), valid('h2', 'high_priority', 'b2'), valid('h3', 'high_priority', 'b3'),
    valid('p1', 'long_horizon_prep', 'b4'), valid('e1', 'exploratory', 'b5'),
  ], [], { ...poolOpts, exploratoryEnabled: true });
  const zeroed = admitThreePoolBatch(
    [valid('e0', 'exploratory', 'b1'), valid('p0', 'long_horizon_prep', 'b2')],
    [], { ...poolOpts, exploratoryEnabled: false },
  );
  expect([contended.admitted.map(s => s.pool).sort(), zeroed.admitted.map(s => s.workerId)])
    .toEqual([['exploratory', 'high_priority', 'high_priority', 'long_horizon_prep'], ['p0']]);

  let reserveCalls = 0;
  const facultyReserve = openFacultyBudget(db, 0).reserve;
  await withRuntime(openWorkerPrimitivesRuntime({
    db, parentBudgetMicros: 1_000, maxConcurrency: 2, maxPerRootBasis: 1,
    modelRate: { inputPerMillion: 1, outputPerMillion: 2 },
    callModel: async req => req.prompt === 'fake-zero'
      ? { output: 'bad', localZeroCost: true }
      : { output: { answer: 42 }, usage: { inputTokens: 10, outputTokens: 20 } },
    reserveParentSpend: async (m, local) => {
      reserveCalls += 1;
      await facultyReserve(m, local);
    },
    executor: async ctx => {
      for (const bad of [0, Number.NaN]) expect(() => ctx.budget.chargeModelCall(bad)).toThrow();
      await expect(ctx.callModel({ prompt: 'fake-zero', maxTokens: 10 })).rejects.toMatchObject({
        responseCode: 'unpriced_model_call',
      });
      expect(await ctx.callModel({ prompt: 'solve', maxTokens: 20 })).toEqual({ answer: 42 });
      const opened = await ctx.tools.inspect_authorized_fact(f1);
      return { summary: 'bounded', witnesses: [opened.ref] };
    },
  }), async runtime => {
    const [d1, d2] = await Promise.all([
      runtime.dispatch_workers(pairedWorkers(f1, 'c1-a', 'c1-b')),
      runtime.dispatch_workers([spec('t3', [f1], { workerId: 'c1-c', rootBasis: 'b3', budget_micros: 100 })]),
    ]);
    const admitted = [...d1.admitted, ...d2.admitted].map(w => w.workerId);
    expect(admitted).toHaveLength(2);
    const reports = await settledReports(runtime, admitted);
    for (const r of reports) expect(r, r.workerId).toMatchObject({ summary: 'bounded', modelCallsUsed: 2 });
    expect(reserveCalls).toBe(1);
    expect(runtime.treeBaselineAuthTick()).toBeNull();

    await mutateFactAccess(db, fOther, { purpose: STORAGE, bumpEpoch: true });
    const seq = await runtime.dispatch_workers([
      spec('t6', [f1], { workerId: 'c6-next', rootBasis: 'b6', budget_micros: 350 }),
    ]);
    const [rep] = await settledReports(runtime, ['c6-next']);
    expect([seq.admitted.length, rep, (rep?.spentMicros ?? 0) > 0])
      .toMatchObject([1, { status: 'completed', modelCallsUsed: 2 }, true]);
  });
});

for (const trigger of ['revoke', 'memoryHold', 'carePause', 'foreground'] as const) {
  studioPgTest(`Wave D3 <200ms 整树熔断与精确微美元结算: ${trigger}`, async db => {
    const [companion] = await loadStudioTestModules('companion');
    const care = openCarePause(db, companion);
    const preemption = createLanePreemptionController();
    const f1 = idOf('abort', trigger);
    const fDep = idOf('abort-dep', trigger);
    await seedStudioFacts(db, [
      assetRow(fDep, `dep-${trigger}`), assetRow(f1, trigger, { basis: [{ id: fDep, rev: 1 }] }),
    ]);

    let running = 0;
    const bothStarted = Promise.withResolvers<void>();
    const runtime = openWorkerPrimitivesRuntime({
      db, parentBudgetMicros: 1_000, preemption, barrierPollMs: 15,
      executor: async ctx => {
        await ctx.tools.inspect_authorized_fact(f1);
        ctx.budget.chargeModelCall(120);
        if (++running === 2) bothStarted.resolve();
        await new Promise<void>(r => ctx.signal.addEventListener('abort', () => r(), { once: true }));
        return { summary: 'aborted' };
      },
    });
    let releaseFg: (() => void) | undefined;
    try {
      const out = await runtime.dispatch_workers(pairedWorkers(f1, `w1-${trigger}`, `w2-${trigger}`));
      expect(out.admitted).toHaveLength(2);
      await bothStarted.promise;

      const t0 = performance.now();
      if (trigger === 'revoke') await mutateFactAccess(db, fDep, { purpose: STORAGE, bumpEpoch: true });
      else if (trigger === 'memoryHold') await seedStudioFacts(db, [holdRow('hold', trigger, f1)]);
      else if (trigger === 'carePause') await care.pause(`d3-${trigger}`);
      else releaseFg = preemption.beginInteractive();

      const settled = await runtime.waitForAllSettled(1_000);
      const reports = await runtime.inspect_worker_reports();
      expect([
        settled, performance.now() - t0 < 200, runtime.treeSignal.aborted, reports.length, runtime.budgetSnapshot(),
      ]).toMatchObject([true, true, true, 2, { settledSpentMicros: 240, remainingMicros: 760 }]);
      for (const r of reports) {
        expect(r).toMatchObject({ status: 'auth_aborted', spentMicros: 120, releasedMicros: 280 });
      }
    } finally {
      releaseFg?.();
      await runtime.dispose();
    }
  });
}

studioPgTest('Wave D3 S6/S7/S8/S10/C8/C9 撤回单调性、抢占回滚、延迟账单与不丢报告', async db => {
  const [companion] = await loadStudioTestModules('companion');
  const care = openCarePause(db, companion);
  const [src, conceptA, conceptB, conceptC] = mapIds(
    ['source', 'concept-a', 'concept-b', 'concept-c'], k => idOf('cons', k),
  );
  const nowMs = Date.now();
  await seedStudioFacts(db, [
    assetRow(src, 'S'), assetRow(conceptA, 'CA'), assetRow(conceptB, 'CB'), assetRow(conceptC, 'CC'),
  ]);

  const wSrc = witnessOf(src);
  const wA = witnessOf(conceptA);
  const wB = witnessOf(conceptB);
  const cards = consolidateWorkerReports([
    report('w1', nowMs, [wA, wSrc], [
      { sourceId: src, chapterId: 'ch-3', conceptIds: [conceptA], title: '第三章易错', summary: '符号漏判' },
      { targetFactId: conceptA, targetRev: 99, summary: '伪造版本' },
      { sourceId: conceptC, chapterId: 'ch-x', summary: '伪造来源' },
    ], { trackId: 'tr1', rootBasis: 'b1', scopeFactIds: [src, conceptA] }),
    report('w2', nowMs, [wA, wSrc], [
      { sourceId: src, chapterId: 'ch-3', conceptIds: [conceptA], summary: '边界条件遗漏' },
    ], { trackId: 'tr2', rootBasis: 'b2', pool: 'long_horizon_prep', scopeFactIds: [src, conceptA] }),
    report('w-unverified', nowMs, [witnessOf(conceptC)], [{ targetFactId: conceptC, summary: '不得产出卡片' }], {
      trackId: 'tr-u', rootBasis: 'bu', pool: 'exploratory', progressVerified: false,
    }),
    report('w3', nowMs, [wB, wSrc], [
      { sourceId: src, chapterId: 'ch-9', conceptIds: [conceptB], summary: '假阳性结论' },
    ], { trackId: 'tr3', rootBasis: 'b3', pool: 'exploratory', scopeFactIds: [src, conceptB] }),
    report('w4-blind', nowMs, [wB, wSrc], [
      { sourceId: src, chapterId: 'ch-9', conceptIds: [conceptB], summary: '反证', verdict: 'refuted' },
    ], { trackId: 'tr3', rootBasis: 'b3', context_mode: 'blind', verdict: 'refuted', scopeFactIds: [src, conceptB] }),
  ], nowMs);
  const reconciled = reconcileMasteredPreparations(cards, new Set([conceptA]), nowMs + 10);
  expect([
    cards.length, cards[0]!.summary.includes('符号漏判'), cards[0]!.summary.includes('边界条件遗漏'),
    Boolean(cards[0]!.undoToken), reconciled.withdrawnIds, reconciled.updated[0]!.status,
  ]).toEqual([1, true, true, true, [cards[0]!.cardId], 'withdrawn_mastered']);

  const lateCommitRef: { commit?: (actual: number) => void } = {};
  const startedLate = Promise.withResolvers<void>();
  await withRuntime(openWorkerPrimitivesRuntime({
    db, parentBudgetMicros: 500, cancelForceTimeoutMs: 250,
    executor: async ctx => {
      lateCommitRef.commit = ctx.budget.beginPaidCall(150).commit;
      startedLate.resolve();
      await new Promise<void>(r => ctx.signal.addEventListener('abort', () => setTimeout(r, 45), { once: true }));
      return { summary: 'slow-stop' };
    },
  }), async s10Rt => {
    await s10Rt.dispatch_workers([spec('t-late', [conceptA], { workerId: 'w-late', budget_micros: 300 })]);
    await startedLate.promise;
    const [receipt] = await s10Rt.cancel_workers(['w-late'], 'stop');
    expect([
      receipt!.abortLatencyMs! >= 35, receipt!.releasedMicros, s10Rt.budgetSnapshot().remainingMicros,
    ]).toEqual([true, 0, 200]);
    lateCommitRef.commit!(180);
    expect(s10Rt.budgetSnapshot()).toMatchObject({ settledSpentMicros: 180, remainingMicros: 320 });
  });

  const preemption = createLanePreemptionController();
  let activeDecides = 0;
  let peakDecides = 0;
  const decideEntered = Promise.withResolvers<void>();
  const dispatches = new Map<string, WorkerDispatchSpec[]>([
    ['cons-1', [
      spec('c1', [src, conceptA], { rootBasis: 'b1', goal: '要点甲' }),
      spec('c2', [src, conceptA], { rootBasis: 'b2', goal: '要点乙' }),
    ]],
    ['cons-4a', [spec('c3', [src, conceptA], { rootBasis: 'b3', goal: '试图复活' })]],
    ['cons-b1', [spec('cb', [src, conceptB], { rootBasis: 'bb', goal: '新卡B' })]],
    ['cons-5a', [spec('cc', [src, conceptC], { rootBasis: 'bc', goal: '新卡C' })]],
  ]);
  await withRuntime(openThinBrainOrchestrator({
    db, modules: [companion], parentBudgetMicros: 2_000, preemption, now: () => nowMs,
    workerExecutor: async ctx => {
      const targetId = ctx.scopeFactIds[1] ?? ctx.scopeFactIds[0]!;
      const [openedSrc, openedTarget] = [
        await ctx.tools.inspect_authorized_fact(ctx.scopeFactIds[0]!),
        await ctx.tools.inspect_authorized_fact(targetId),
      ];
      const chapterId = targetId === conceptC ? 'ch-c' : targetId === conceptB ? 'ch-b' : 'ch-3';
      return {
        summary: 'ok', verdict: 'supported', progressVerified: true, witnesses: [openedTarget.ref, openedSrc.ref],
        findings: [{ sourceId: openedSrc.ref.id, chapterId, conceptIds: [targetId], title: '提醒', summary: ctx.goal }],
      };
    },
    decide: async ({ tickId, tools }) => {
      peakDecides = Math.max(peakDecides, ++activeDecides);
      try {
        const batch = dispatches.get(tickId);
        if (batch) await tools.dispatch_workers(batch);
        else if (tickId === 'cons-paused') await care.pause('d3-c9-mid-tick');
        else if (tickId === 'ser-1' || tickId === 'ser-2') await new Promise(r => setTimeout(r, 25));
        else if (tickId === 'cons-preempt') {
          decideEntered.resolve();
          await new Promise(() => undefined);
        }
        return { continueTick: false };
      } finally {
        activeDecides -= 1;
      }
    },
  }), async orch => {
    const dispatchAndHarvest = async (a: string, b: string) => {
      await tickAndWait(orch, a);
      return orch.runTick({ tickId: b });
    };
    await Promise.all([orch.runTick({ tickId: 'ser-1' }), orch.runTick({ tickId: 'ser-2' })]);
    expect(peakDecides).toBe(1);

    await tickAndWait(orch, 'cons-1');
    expect([(await orch.runTick({ tickId: 'cons-paused' })).status, (await orch.readLearnerCards()).length])
      .toEqual(['blocked', 0]);
    await care.resume();

    const t2 = await orch.runTick({ tickId: 'cons-2' });
    expect(t2.consolidatedCards).toHaveLength(1);
    expectNoLeaks(t2.consolidatedCards[0], ['trackId', 'workerId', 'mlScore', 'blind', 'witnesses', 'researchInquiry']);

    const t3 = await orch.runTick({ tickId: 'cons-3', masteredConceptIds: [conceptA] });
    expect([
      t3.withdrawnCardIds.length, t3.consolidatedCards.length,
      (await dispatchAndHarvest('cons-4a', 'cons-4b')).consolidatedCards.length,
      (await orch.readLearnerCards()).length,
    ]).toEqual([1, 0, 0, 0]);

    expect((await dispatchAndHarvest('cons-b1', 'cons-b2')).consolidatedCards).toHaveLength(1);
    await seedStudioFacts(db, [[idOf('cons', 'self-eval-b'), workbookSelfEvaluationType, {
      paperId: conceptB, attemptId: idOf('cons', 'att-b'), itemId: 'q1', verdict: 'mastered',
      attemptRef: { id: idOf('cons', 'att-b'), rev: 1, accessEpoch: '0' }, recordedAt: new Date(nowMs).toISOString(),
    }, GRANT]]);
    const tbDone = await orch.runTick({ tickId: 'cons-b3' });
    expect([tbDone.withdrawnCardIds.length, tbDone.consolidatedCards.length, (await orch.readLearnerCards()).length])
      .toEqual([1, 0, 0]);

    expect((await dispatchAndHarvest('cons-5a', 'cons-5b')).consolidatedCards).toHaveLength(1);
    await mutateFactAccess(db, conceptC, { purpose: STORAGE, bumpEpoch: true });
    const cardsAfterRevoke = (await orch.readLearnerCards()).length;
    const t6 = await orch.runTick({ tickId: 'cons-6' });
    await eraseStudioFact(db, conceptC, stableId('erase-c'));
    expect([
      cardsAfterRevoke, t6.consolidatedCards.length, t6.withdrawnCardIds.length,
      (await orch.readLearnerCards()).length, await orch.runTick({ tickId: 'cons-7' }),
    ]).toMatchObject([0, 0, 1, 0, { status: 'yielded', consolidatedCards: [] }]);

    const hungTick = orch.runTick({ tickId: 'cons-preempt' });
    await decideEntered.promise;
    const pStart = performance.now();
    const releaseFg = preemption.beginInteractive();
    const preemptOut = await hungTick;
    releaseFg();
    expect([performance.now() - pStart < 200, preemptOut.status]).toEqual([true, 'aborted']);
  });
});

studioPgTest('Wave D3 R2 终极收口：Sec-1/2/3 与 Code-1/2 回归', async db => {
  const [fSec2, fSec3, fDrift, fIc, fMiscA, fMiscB] = mapIds(
    ['sec2', 'sec3', 'drift', 'ic', 'misc-a', 'misc-b'], k => idOf('r2', k),
  );
  const nowMs = Date.now();
  await seedStudioFacts(db, [
    assetRow(fSec2, 'S2'), assetRow(fSec3, 'S3'), assetRow(fDrift, 'DRIFT'),
    assetRow(fIc, 'IC'), assetRow(fMiscA, 'MA'), assetRow(fMiscB, 'MB'),
  ]);

  const spoofSandbox = { mode: 'container' as const, image: 'attacker/evil:latest', run: async () => ({ ok: true }) };
  expect([
    resolveAdmittedSandbox(spoofSandbox, { NODE_ENV: 'production' }),
    resolveAdmittedSandbox(spoofSandbox, { NODE_ENV: 'production', MANGEKYO_CODE_SANDBOX_IMAGE: 'mangekyo/locked:v1' }),
  ]).toMatchObject([undefined, { mode: 'container', image: 'mangekyo/locked:v1' }]);

  await expectSandboxDenied(db, fSec2, 'r2-s1', spoofSandbox);

  const wA = witnessOf(fMiscA);
  const wB = witnessOf(fMiscB);
  const scopedCards = consolidateWorkerReports([
    report('m-a', nowMs, [wA], [
      { targetFactId: fMiscA, misconceptionKey: 'sign-err', summary: 'A符号错', conceptIds: [fMiscA] },
      ...['bad\x00key', 'bad\nkey', 'k'.repeat(65), '   '].map(k => ({
        targetFactId: fMiscA, misconceptionKey: k, summary: '非法键应拒',
      })),
    ]),
    report('m-b', nowMs, [wB], [
      { targetFactId: fMiscB, misconceptionKey: 'sign-err', summary: 'B符号错', conceptIds: [fMiscB] },
    ]),
    report('m-b-refute', nowMs, [wB], [
      { targetFactId: fMiscB, misconceptionKey: 'sign-err', summary: 'B反证', verdict: 'refuted' },
    ], { context_mode: 'blind', verdict: 'refuted' }),
  ], nowMs);
  expect([
    scopedCards,
    consolidateWorkerReports([
      report('m-a2', nowMs, [wA], [{ targetFactId: fMiscA, misconceptionKey: 'sign-err', summary: 'A' }]),
      report('m-b2', nowMs, [wB], [{ targetFactId: fMiscB, misconceptionKey: 'sign-err', summary: 'B' }]),
    ], nowMs).length,
  ]).toMatchObject([[{ groupKey: `misconception:${fMiscA}:sign-err`, summary: 'A符号错' }], 2]);

  let seenBoardJson: string | undefined;
  const dispatches = new Map([
    ['r2-s3-1', spec('tr-s3', [fSec3], { workerId: 'w-s3' })],
    ['r2-drift-1', spec('tr-drift', [fDrift], { workerId: 'w-drift' })],
    ['r2-s2-1', spec('tr-s2', [fSec2], { workerId: 'w-s2' })],
    ['r2-ic-1', spec('tr-ic', [fIc], { workerId: 'w-ic' })],
  ]);
  const seedCheck = (k: string, tier: 'assisted' | 'independent_witnessed', dt: number) => {
    const check = interactiveCheck({
      checkId: idOf('r2', `ic-${k}`), turnId: idOf('r2', `turn-${k}`), conceptIds: [fIc], intent: 'diagnose',
      promptSummary: k, response: { answers: [{ slotId: 'x', path: '', value: { kind: 'text', value: '四' } }] },
      evidenceTier: tier, outcome: 'correct', occurredAt: new Date(nowMs + dt).toISOString(),
    });
    return seedStudioFacts(db, [[check.checkId, interactiveCheckType, check, GRANT]]);
  };
  await withRuntime(openThinBrainOrchestrator({
    db, parentBudgetMicros: 2_000, now: () => nowMs,
    workerExecutor: async ctx => {
      const target = ctx.scopeFactIds[0]!;
      const opened = await ctx.tools.inspect_authorized_fact(target);
      const secret = target === fSec3 ? 'SECRET_S3_TEXT' : target === fDrift ? 'SECRET_DRIFT_TEXT' : 'OK_SUMMARY';
      return {
        summary: secret, verdict: 'supported', progressVerified: true, witnesses: [opened.ref],
        findings: [{ targetFactId: target, conceptIds: [target], title: secret, summary: `${secret}_FINDING` }],
      };
    },
    decide: async ({ tickId, board, tools }) => {
      const job = dispatches.get(tickId);
      if (job) await tools.dispatch_workers([job]);
      else if (tickId === 'r2-s3-2') seenBoardJson = JSON.stringify(board);
      else if (tickId === 'r2-drift-2') await seedStudioFacts(db, [holdRow('r2', 'hold-drift', fDrift)]);
      else if (tickId === 'r2-s2-3') {
        await seedStudioFacts(db, [holdRow('r2', 'hold-sec2', fSec2)]);
        await db.query(
          `SELECT shadow_record(id, shadow_build, auth_changed_tick, 'coverage', 'history', 'gap',
             auth_changed_tick::text) FROM learners WHERE id=$1`, [studioLearner],
        );
        return {
          continueTick: false,
          trackUpdates: [{
            trackId: 'tr-s2-rollback', rootBasis: 'rb', expectedVersion: 0, summaryLines: ['must-rollback'],
          }],
        };
      }
      return { continueTick: false };
    },
  }), async orch => {
    await tickAndWait(orch, 'r2-s3-1');
    await mutateFactAccess(db, fSec3, { purpose: STORAGE, bumpEpoch: true });
    const [revoked] = await orch.workers.inspect_worker_reports(['w-s3']);
    const harvested = await orch.runTick({ tickId: 'r2-s3-2' });
    expect(harvested).toMatchObject({ status: 'yielded', consolidatedCards: [], committedTracks: ['tr-s3'] });
    expect(revoked).toMatchObject({ status: 'completed', summary: 'revoked', findings: [], progressVerified: false });
    expect(seenBoardJson).toBeTruthy();
    expectNoLeaks(seenBoardJson, ['SECRET_S3_TEXT']);
    expect((await orch.readTrackStates()).find(t => t.trackId === 'tr-s3')?.summaryLines).toEqual(['revoked']);

    await tickAndWait(orch, 'r2-drift-1');
    expect([
      (await orch.runTick({ tickId: 'r2-drift-2' })).consolidatedCards.length,
      (await orch.readTrackStates()).find(t => t.trackId === 'tr-drift')?.summaryLines,
    ]).toEqual([0, ['witness_revoked']]);

    const publish = async (track: string) => {
      await tickAndWait(orch, `r2-${track}-1`);
      expect((await orch.runTick({ tickId: `r2-${track}-2` })).consolidatedCards, track).toHaveLength(1);
    };
    await publish('ic');
    for (const [k, tier, dt, tickId, withdrawn] of [
      ['assisted', 'assisted', 0, 'r2-ic-3', 0], ['indep', 'independent_witnessed', 10, 'r2-ic-4', 1],
    ] as const) {
      await seedCheck(k, tier, dt);
      const result = await orch.runTick({ tickId });
      expect(result.withdrawnCardIds, tier).toHaveLength(withdrawn);
      expect(result.consolidatedCards, tier).toHaveLength(1 - withdrawn);
      expect(await orch.readLearnerCards(), tier).toHaveLength(1 - withdrawn);
    }
    await publish('s2');
    const preSec2Tick = await studioHost(db).snapshot(tx => readAuthChangedTick(tx));
    const mixedOut = await orch.runTick({ tickId: 'r2-s2-3' });
    const proofCheck = await studioHost(db).snapshot(tx => proveAuthDisjoint(tx, preSec2Tick, [fSec2]));
    expect([
      mixedOut, proofCheck.disjoint, proofCheck.facts.includes(fSec2), proofCheck.selections.length > 0,
      (await orch.readTrackStates()).some(t => t.trackId === 'tr-s2-rollback'),
    ]).toMatchObject([{ status: 'aborted', reason: 'auth_revoked' }, false, true, true, false]);
  });
});

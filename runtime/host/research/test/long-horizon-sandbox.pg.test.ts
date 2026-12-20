import { expect } from 'vitest';
import {
  commandId, derivationId, eraseOriginal, factId, listPendingProposals, readObjectCatalog,
  storeSettledValue, turnOnlyPurpose, type Db, type DbTransaction, type FactId, type Tick,
} from '@mangekyo/kernel/host-api';
import { createPythonDeriverHost } from '@mangekyo/python-deriver';
import { mutateFactAccess, seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openLongHorizonSandbox } from '../long-horizon-sandbox.ts';

const NOW = '2026-05-10T12:00:00.000Z';
const write = (db: Db, fn: (tx: DbTransaction, tick: Tick) => Promise<void> | void) =>
  studioHost(db).lockedTx(tx => tx.withLearnerWrite(async tick => { await fn(tx, tick); }));

const seedConcept = (
  tx: DbTransaction, tick: Tick, id: FactId, title: string, extra: Record<string, unknown> = {},
  purpose: string[] = ['storage', 'teaching'],
) => seedStudioFact(tx, tick, id, 'content.asset', { kind: 'concept', title, ...extra }, purpose);

const seedAttempt = (
  tx: DbTransaction, tick: Tick, id: FactId, submittedAt: string, mins = 50,
  purpose: string[] = ['storage', 'teaching'], extra: Record<string, unknown> = {},
) => seedStudioFact(tx, tick, id, 'activity.workbookAttempt', {
  submittedAt, effectiveDurationMs: mins * 60_000, totalItems: 10, completedItems: 8,
  skippedItems: 1, helpEvents: 0, answers: { q1: 'a' }, ...extra,
}, purpose);

async function seedCognition(
  db: Db, beliefs: readonly { kc_id: string; state: 'observed' | 'prior_belief' | 'unknown';
    probability?: number; stability_days?: number; r_now?: number }[],
) {
  await write(db, async (tx, tick) => {
    await storeSettledValue(tx, tick, {
      kind: 'publish', id: derivationId(stableId('d2-cog', NOW)), previous: null,
      key: 'learner-default', slotType: 'learner.cognition', deriver: 'learner/cognition@6.1',
      scope: {},
      value: {
        kind: 'value',
        value: {
          method_version: 'cognition@6.1', state: 'known', state_vector: [],
          uncertainty: { kind: 'interval', low: 0.4, high: 0.6 },
          ranked_candidates: [], anomalies: [], beliefs_v2: beliefs,
        },
      },
      manifest: { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs: [] },
    }, { onSlotChanged: async () => {} });
  });
}

async function withSandbox<T>(db: Db, run: (sb: ReturnType<typeof openLongHorizonSandbox>) => Promise<T>) {
  const pythonHost = createPythonDeriverHost({ maxWorkers: 1 });
  try {
    return await run(openLongHorizonSandbox(db, { pythonHost, now: () => NOW }));
  } finally {
    await pythonHost.close();
  }
}

studioPgTest('MAN-681 冷启动诚实报 unknown 与宽区间，不编造确定性也不改写三态信念', async db => {
  const c0 = factId(stableId('d2-cold-c0'));
  const g0 = factId(stableId('d2-cold-g0'));
  await write(db, async (tx, tick) => {
    await seedConcept(tx, tick, c0, '初识矩阵', { scopeId: 'scope-init' });
    await seedStudioFact(tx, tick, g0, 'activity.studyGoal', { text: '打牢基础', status: 'active' }, ['storage']);
    await seedAttempt(tx, tick, factId(stableId('d2-cold-a1')), '2026-05-09T10:00:00.000Z', 25);
  });

  const snap = await withSandbox(db, sb => sb.evaluate({ seed: 7 }));
  expect(snap.mpc.mutates_three_state_beliefs).toBe(false);
  expect(snap.mpc.capacity.status).toBe('unknown');
  expect(snap.mpc.capacity.weekly_hours[0]!.high - snap.mpc.capacity.weekly_hours[0]!.low).toBeGreaterThan(4);
  expect(snap.mpc.trajectories[0]).toMatchObject({ goal_id: g0, status: 'unknown', p_on_track: null });
  expect(snap.mpc.bandit.status).toBe('unknown');
  expect(snap.mpc.risk_ranking[0]).toMatchObject({ concept_id: c0, belief_state: 'unknown' });
  expect(snap.alignmentBrief).toBeNull();
});

studioPgTest('MAN-681 断档 4 天零愧疚平滑重排、S4 枢纽排序、L3 绿灯备料与红灯 10 秒显式确认', async db => {
  const hub = factId(stableId('d2-hub'));
  const child1 = factId(stableId('d2-child1'));
  const child2 = factId(stableId('d2-child2'));
  const periph = factId(stableId('d2-periph'));
  const goalId = factId(stableId('d2-goal'));
  const examId = factId(stableId('d2-exam'));
  const arcId = factId(stableId('strategic-singleton', studioLearner, 'plan.campaignArc'));
  const triageId = factId(stableId('strategic-singleton', studioLearner, 'plan.triagePolicy'));

  await write(db, async (tx, tick) => {
    await seedConcept(tx, tick, hub, '线性变换核心', {
      scopeId: 'core-scope', scopeLabel: '线性变换', examWeight: 3.0, estFirstStudyHours: 6,
    });
    await seedConcept(tx, tick, child1, '特征值', {
      scopeId: 'core-scope', scopeLabel: '线性变换', examWeight: 2.0, estFirstStudyHours: 5,
      campaignEnterDays: 9,
    });
    await seedConcept(tx, tick, child2, '相似对角化', {
      scopeId: 'core-scope', scopeLabel: '线性变换', examWeight: 2.0, estFirstStudyHours: 5,
    });
    await seedConcept(tx, tick, periph, '冷门证明补充', {
      scopeId: 'periph-scope', scopeLabel: '冷门补充', examWeight: 0.8, estFirstStudyHours: 7,
      campaignEnterDays: 14,
    });
    await seedStudioFact(tx, tick, factId(stableId('d2-e1')), 'content.knowledgeEdge', {
      kind: 'prereq_of', from: { id: hub }, to: { id: child1 }, weight: 0.9,
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, factId(stableId('d2-e2')), 'content.knowledgeEdge', {
      kind: 'prereq_of', from: { id: hub }, to: { id: child2 }, weight: 0.9,
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, factId(stableId('d2-mis')), 'learner.misconception', {
      conceptId: hub, occurrenceCount: 3,
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, goalId, 'activity.studyGoal', {
      text: '期中线性代数通关', status: 'active',
    }, ['storage']);
    await seedStudioFact(tx, tick, examId, 'plan.rule', {
      kind: 'exam', title: '线代期中', date: '2026-05-24', scope: [], weights: [],
    }, ['storage']);
    await seedStudioFact(tx, tick, arcId, 'plan.campaignArc', {
      weeklyAvailableHours: 6, weeksRemaining: 2,
    }, ['storage', 'teaching']);
    // 6 historical attempts ending 4 days before NOW (2026-05-06 -> 4-day gap)
    for (const [idx, day] of [
      '2026-04-30', '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-06',
    ].entries()) {
      await seedAttempt(tx, tick, factId(stableId('d2-gap-att', String(idx))), `${day}T10:00:00.000Z`, 45);
    }
  });
  await seedCognition(db, [
    { kc_id: hub, state: 'observed', probability: 0.40, stability_days: 5, r_now: 0.78 },
    { kc_id: child1, state: 'observed', probability: 0.48, stability_days: 6, r_now: 0.80 },
    { kc_id: child2, state: 'observed', probability: 0.52, stability_days: 6, r_now: 0.82 },
    { kc_id: periph, state: 'observed', probability: 0.40, stability_days: 5, r_now: 0.78 },
  ]);

  await withSandbox(db, async sb => {
    const snap = await sb.evaluate({ seed: 101 });
    // Zero-guilt 4-day gap smooth rescheduling: foreground <= 2 steps, 0 overdue red badges
    expect(snap.horizon.inactiveDays).toBe(4);
    expect(snap.horizon.rescheduleMode).toBe('silent_smooth');
    expect(snap.horizon.guiltFree).toBe(true);
    expect(snap.horizon.overdueCount).toBe(0);
    expect(snap.horizon.overdueBadges).toEqual([]);
    expect(snap.horizon.nextSteps.length).toBeGreaterThanOrEqual(1);
    expect(snap.horizon.nextSteps.length).toBeLessThanOrEqual(2);
    // S4 hub outranks peripheral detail
    expect(snap.mpc.risk_ranking[0]!.concept_id).toBe(hub);
    expect(snap.mpc.risk_ranking[0]!.role).toBe('bottleneck_hub');
    const periphRisk = snap.mpc.risk_ranking.find(r => r.concept_id === periph)!;
    expect(periphRisk.role).toBe('peripheral_detail');
    // L3 green-light prep & 7d/14d WAIT transfer probe
    expect(snap.greenLightPrep.autonomyColor).toBe('green');
    expect(snap.greenLightPrep.interruptive).toBe(false);
    expect(snap.greenLightPrep.preparedCandidates.some(p => p.conceptId === periph)).toBe(true);
    expect(snap.greenLightPrep.waitTransferInquiries[0]).toMatchObject({
      conceptId: hub, probeDelaysDays: [7, 14], action: 'wait',
    });
    // Red-light 10s alignment brief emitted, NEVER mutates goal/triage on evaluate
    const brief = snap.alignmentBrief!;
    expect(brief).not.toBeNull();
    expect(brief.autonomyColor).toBe('red');
    expect(brief.autonomyLevel).toBe(3);
    expect(brief.estimatedDecisionSeconds).toBe(10);
    expect(brief.options.length).toBeGreaterThanOrEqual(2);
    expect(brief.options.length).toBeLessThanOrEqual(3);

    const readTriage = () => studioHost(db).snapshot(tx =>
      readObjectCatalog(tx, { types: ['plan.triagePolicy'], purpose: 'storage', limit: 8 }));
    expect(await readTriage()).toHaveLength(0);

    // Unconfirmed call rejected; AI call intercepted to proposal without writing triage/goal
    await expect(sb.confirmAlignment({
      briefId: brief.briefId, optionId: 'triage_peripheral', confirmed: false,
    })).rejects.toMatchObject({ status: 400, responseCode: 'confirmation_required' });

    const aiRes = await sb.confirmAlignment({
      briefId: brief.briefId, optionId: 'triage_peripheral', confirmed: true, actor: 'companion',
      triageUpdate: { scopeId: 'periph-scope', tier: 'parked', label: '冷门补充' },
    });
    expect(aiRes).toMatchObject({ committed: false, proposedOnly: true, wroteCount: 0 });
    expect(await readTriage()).toHaveLength(0);
    expect((await studioHost(db).snapshot(tx => listPendingProposals(tx))).rows.length).toBeGreaterThanOrEqual(1);

    // Explicit learner confirmation commits plan.alignmentDecision + plan.triagePolicy atomically
    const committed = await sb.confirmAlignment({
      briefId: brief.briefId, optionId: 'triage_peripheral', confirmed: true, actor: 'learner',
      triageUpdate: {
        scopeId: 'periph-scope', tier: 'parked', label: '冷门补充', revisitCondition: '考后复议',
      },
      goalUpdate: { id: goalId, expectedRev: 1, status: 'paused' },
    });
    expect(committed).toMatchObject({ committed: true, proposedOnly: false, wroteCount: 3 });
    const savedTriage = await readTriage();
    expect(savedTriage).toHaveLength(1);
    expect(savedTriage[0]!.id).toBe(triageId);
    const savedGoal = await studioHost(db).snapshot(tx =>
      readObjectCatalog(tx, { types: ['activity.studyGoal'], purpose: 'storage', limit: 8 }));
    expect(savedGoal[0]!.data).toMatchObject({ status: 'paused' });
    // After confirmation, same briefId is not re-prompted
    const after = await sb.evaluate({ seed: 101 });
    expect(after.alignmentBrief).toBeNull();
  });
});

studioPgTest('MAN-681 隐私隔离零泄漏与 dismiss/undo 负奖励墓碑降温不复扰', async db => {
  const allowed = factId(stableId('d2-priv-ok'));
  const undone = factId(stableId('d2-priv-undo'));
  const secondary = factId(stableId('d2-priv-ok2'));
  const storageOnly = factId(stableId('d2-priv-storage'));
  const heldConcept = factId(stableId('d2-priv-held'));
  const retractedConcept = factId(stableId('d2-priv-retracted'));
  const erasedConcept = factId(stableId('d2-priv-erased'));
  const curiosityConcept = factId(stableId('d2-priv-curiosity'));
  const turnOnlyConcept = factId(stableId('d2-priv-turnonly'));
  const offeringId = factId(stableId('d2-off-ok'));
  const undoneOffId = factId(stableId('d2-off-undo'));

  await write(db, async (tx, tick) => {
    await seedConcept(tx, tick, allowed, '获准概念一', { scopeId: 'ok-s1', examWeight: 2.0 });
    await seedConcept(tx, tick, undone, '撤销概念', { scopeId: 'ok-s-undo', examWeight: 1.8 });
    await seedConcept(tx, tick, secondary, '获准概念二', { scopeId: 'ok-s2', examWeight: 1.5 });
    await seedConcept(tx, tick, storageOnly, '仅存储机密', { scopeId: 's-priv' }, ['storage']);
    await seedConcept(tx, tick, heldConcept, '暂缓敏感概念', { scopeId: 's-held' });
    await seedStudioFact(tx, tick, factId(stableId('d2-hold-rec')), 'companion.memoryHold', {
      target: heldConcept, held: true,
    }, ['storage']);
    await seedConcept(tx, tick, retractedConcept, '已撤权概念', { scopeId: 's-ret' });
    await seedConcept(tx, tick, erasedConcept, '已擦除概念', { scopeId: 's-erase' });
    await seedConcept(tx, tick, curiosityConcept, '好奇心旷野', {
      scopeId: 's-cur', curiosityWilderness: true,
    }, ['storage', 'teaching', 'curiosity']);
    await seedConcept(tx, tick, turnOnlyConcept, '仅本轮概念', {
      scopeId: 's-to', turnOnly: true,
    }, ['storage', 'teaching', turnOnlyPurpose(stableId('turn-1'))]);
    // Offering + dismiss surfaceActivity on `allowed`, plus undo surfaceActivity on `undone`
    await seedStudioFact(tx, tick, offeringId, 'companion.offering', {
      target: allowed, intentKey: 'practice:ok-s1', actionKind: 'micro_practice', status: 'active',
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, factId(stableId('d2-dismiss-act')), 'companion.surfaceActivity', {
      action: 'reject', at: Date.parse('2026-05-09T12:00:00.000Z'),
      digest: stableId('dig-1'), watermark: '0', surface: 'today', id: offeringId,
      revision: 1, planRevision: stableId('plan-rev'), directiveId: stableId('dir-1'), reopenAt: null,
    }, ['storage']);
    await seedStudioFact(tx, tick, undoneOffId, 'companion.offering', {
      target: undone, intentKey: 'practice:ok-s-undo', actionKind: 'minefield_block', status: 'active',
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, factId(stableId('d2-undo-act')), 'companion.surfaceActivity', {
      action: 'undo', at: Date.parse('2026-05-09T13:00:00.000Z'),
      digest: stableId('dig-2'), watermark: '0', directiveId: undoneOffId,
    }, ['storage']);
  });
  await mutateFactAccess(db, retractedConcept, { retract: true });
  await eraseOriginal(db, { learner: studioLearner }, {
    actor: 'learner', confirmed: true, requestId: commandId(stableId('d2-erase-req')),
    root: erasedConcept, expectedRev: 1,
  }, async () => ({ ids: [erasedConcept], commandTypes: [], hasObject: false }), async () => {});

  const snap = await withSandbox(db, sb => sb.evaluate({ seed: 99 }));
  const serialized = JSON.stringify(snap);
  for (const forbidden of [
    storageOnly, heldConcept, retractedConcept, erasedConcept, curiosityConcept, turnOnlyConcept,
    '仅存储机密', '暂缓敏感概念', '已撤权概念', '已擦除概念', '好奇心旷野', '仅本轮概念',
  ]) {
    expect(serialized).not.toContain(forbidden);
  }
  expect(snap.privacyAudit.excludedCuriosityCount).toBeGreaterThanOrEqual(1);
  expect(snap.privacyAudit.excludedTurnOnlyCount).toBeGreaterThanOrEqual(1);

  // Dismissed & undone targets cool across ALL re-skinned action variants and leave foreground nextSteps
  for (const cooledId of [allowed, undone]) {
    const cooledArms = snap.mpc.bandit.arms.filter(a => a.target_id === cooledId && a.action_kind !== 'wait');
    expect(cooledArms.length).toBeGreaterThanOrEqual(3);
    expect(cooledArms.every(a => a.suppressed_by_tombstone && a.cooled && a.posterior_lift_mean < 0)).toBe(true);
    expect(snap.horizon.nextSteps.some(s => s.conceptId === cooledId)).toBe(false);
  }
  expect(snap.horizon.nextSteps.some(s => s.conceptId === secondary)).toBe(true);
});

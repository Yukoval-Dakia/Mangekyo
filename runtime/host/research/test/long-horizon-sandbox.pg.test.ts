import { expect } from 'vitest';
import {
  commandId, factId, listPendingProposals, readObjectCatalog, turnOnlyPurpose, undoCommand,
  type Db, type FactId, type JsonObject,
} from '@mangekyo/kernel/host-api';
import {
  isLongHorizonMpcInput, isLongHorizonMpcResult, type LongHorizonMpcInput,
} from '@mangekyo/python-deriver';
import { extractStrategicStateFromFacts } from '@mangekyo/module-plan/views/strategic-alignment';
import {
  eraseStudioFact, expectNoLeaks, holdSeed, mapIds, mutateFactAccess, seedStudioFacts, studioPgTest,
  type StudioFactSeed,
} from '../../companion/test/fixtures/studio-pg.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, storageRead, studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { openLongHorizonSandbox, type ConfirmAlignmentInput } from '../long-horizon-sandbox.ts';
import {
  publishSettledSlot, STORE_GRANT as STORE, TEACH_GRANT as TEACH, withResearchPython, type SlotFactInput,
} from './fixtures/research-pg.ts';

const NOW = '2026-05-10T12:00:00.000Z';
const cRow = (
  id: FactId, title: string, extra: Record<string, unknown> = {}, purpose: readonly string[] = TEACH,
): StudioFactSeed => [id, 'content.asset', { kind: 'concept', title, ...extra }, purpose];
const attRow = (
  id: FactId, submittedAt: string, mins = 50, purpose: readonly string[] = TEACH, extra: Record<string, unknown> = {},
): StudioFactSeed => [id, 'activity.workbookAttempt', {
  submittedAt, effectiveDurationMs: mins * 60_000, totalItems: 10, completedItems: 8,
  skippedItems: 1, helpEvents: 0, answers: { q1: 'a' }, ...extra,
}, purpose];
const offRow = (id: FactId, target: FactId, intentKey: string, status = 'active'): StudioFactSeed =>
  [id, 'companion.offering', { target, intentKey, actionKind: 'micro_practice', status }, TEACH];
const actRow = (key: string, action: string, atIso: string, extra: Record<string, unknown>): StudioFactSeed =>
  [factId(stableId(key)), 'companion.surfaceActivity', {
    action, at: Date.parse(atIso), digest: stableId('dig', key), watermark: '0', ...extra,
  }, STORE];
const holdRow = (key: string, target: FactId): StudioFactSeed => holdSeed(factId(stableId(key)), target);
const refusalRows = (
  target: FactId, intentKey: string, remId: FactId, fgtId: FactId, managedAt: string, text: string,
): StudioFactSeed[] => {
  const ref = { id: target, rev: 1, accessEpoch: '0' };
  const base = {
    version: 1, category: 'refusal', origin: 'learner', authority: 'directive', sticky: false,
    scope: { kind: 'object', object: target, basis: [ref] }, evidence_refs: [],
    refusal: { goal: 'g', intent_key: intentKey, reopen_condition: { kind: 'learner_request' }, target_ids: [target] },
  };
  return [
    [remId, 'companion.claim', { ...base, action: 'remember', supersedes: null, text, valid_until: null }, STORE],
    [fgtId, 'companion.claim', {
      ...base, action: 'forget', supersedes: { id: remId, rev: 1, accessEpoch: '0' }, managed_at: managedAt,
    }, STORE],
  ];
};
const eraseFact = (db: Db, key: string, root: FactId) =>
  eraseStudioFact(db, root, stableId(key, root), { hasObject: false });
const seedSlotForWitnesses = (
  db: Db, witnessIds: readonly FactId[], idSeed: readonly string[], slotKey: string,
  slotType: string, deriver: string, value: JsonObject, purpose = 'teaching',
) => studioHost(db).lockedTx(tx => tx.withLearnerWrite(async tick => {
  const inputs: SlotFactInput[] = await Promise.all(witnessIds.map(async id => {
    const snap = await storageRead(tx).fact(id, { mode: 'following' });
    return { kind: 'fact', mode: 'following', id: snap.ref.id, rev: snap.ref.rev, accessEpoch: snap.accessEpoch };
  }));
  await publishSettledSlot(tx, tick, { idSeed, slotType, key: slotKey, deriver, purpose, value, inputs });
}));
const seedCognition = (
  db: Db, witnessIds: readonly FactId[],
  beliefs: readonly { kc_id: string; state: 'observed' | 'prior_belief' | 'unknown';
    probability?: number; stability_days?: number; r_now?: number }[],
  slotKey = 'learner-default', purpose = 'teaching',
) => seedSlotForWitnesses(db, witnessIds, ['d2-cog', slotKey, NOW], slotKey, 'learner.cognition',
  'learner/cognition@6.1', {
    method_version: 'cognition@6.1', state: 'known', state_vector: [],
    uncertainty: { kind: 'interval', low: 0.4, high: 0.6 },
    ranked_candidates: [], anomalies: [], beliefs_v2: beliefs,
  }, purpose);
const withSandbox = <T>(db: Db, run: (sb: ReturnType<typeof openLongHorizonSandbox>) => Promise<T>, now = NOW) =>
  withResearchPython(pythonHost => run(openLongHorizonSandbox(db, { pythonHost, now: () => now })));

async function seedDriftScenario(db: Db, prefix: string) {
  const [hub, child1, child2, periph, goalId, examId] = mapIds(
    ['hub', 'child1', 'child2', 'periph', 'goal', 'exam'], k => factId(stableId(prefix, k)),
  );
  const arcId = factId(stableId('strategic-singleton', studioLearner, 'plan.campaignArc'));
  const triageId = factId(stableId('strategic-singleton', studioLearner, 'plan.triagePolicy'));
  const days = ['2026-04-30', '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-06'];
  await seedStudioFacts(db, [
    cRow(hub, '线性变换核心', { scopeId: 'core-scope', scopeLabel: '线性变换', examWeight: 3.0, estFirstStudyHours: 6 }),
    cRow(child1, '特征值', {
      scopeId: 'core-scope', scopeLabel: '线性变换', examWeight: 2.0, estFirstStudyHours: 5, campaignEnterDays: 9,
    }),
    cRow(child2, '相似对角化', { scopeId: 'core-scope', scopeLabel: '线性变换', examWeight: 2.0, estFirstStudyHours: 5 }),
    cRow(periph, '冷门证明补充', {
      scopeId: 'periph-scope', scopeLabel: '冷门补充', examWeight: 0.8, estFirstStudyHours: 7, campaignEnterDays: 14,
    }),
    ...([['e1', child1], ['e2', child2]] as const).map(([k, to]): StudioFactSeed => [
      factId(stableId(prefix, k)), 'content.knowledgeEdge',
      { kind: 'prereq_of', from: { id: hub }, to: { id: to }, weight: 0.9 }, TEACH,
    ]),
    [factId(stableId(prefix, 'mis')), 'learner.misconception', { conceptId: hub, occurrenceCount: 3 }, TEACH],
    [goalId, 'activity.studyGoal', { text: '期中线性代数通关', status: 'active' }, STORE],
    [examId, 'plan.rule', { kind: 'exam', title: '线代期中', date: '2026-05-24', scope: [], weights: [] }, STORE],
    [arcId, 'plan.campaignArc', { weeklyAvailableHours: 6, weeksRemaining: 2 }, TEACH],
    ...days.map((day, idx) => attRow(factId(stableId(prefix, 'att', String(idx))), `${day}T10:00:00.000Z`, 45)),
  ]);
  await seedCognition(db, [hub, child1, child2, periph], [
    { kc_id: hub, state: 'observed', probability: 0.40, stability_days: 5, r_now: 0.78 },
    { kc_id: child1, state: 'observed', probability: 0.48, stability_days: 6, r_now: 0.80 },
    { kc_id: child2, state: 'observed', probability: 0.52, stability_days: 6, r_now: 0.82 },
    { kc_id: periph, state: 'observed', probability: 0.40, stability_days: 5, r_now: 0.78 },
  ]);
  return { hub, child1, child2, periph, goalId, examId, arcId, triageId };
}

studioPgTest('MAN-681 冷启动诚实报 unknown 与宽区间，不编造确定性也不改写三态信念', async db => {
  const c0 = factId(stableId('d2-cold-c0'));
  const g0 = factId(stableId('d2-cold-g0'));
  await seedStudioFacts(db, [
    cRow(c0, '初识矩阵', { scopeId: 'scope-init' }),
    [g0, 'activity.studyGoal', { text: '打牢基础', status: 'active' }, STORE],
    attRow(factId(stableId('d2-cold-a1')), '2026-05-09T10:00:00.000Z', 25),
  ]);
  const snap = await withSandbox(db, sb => sb.evaluate({ seed: 7 }));
  expect([
    snap.mpc.mutates_three_state_beliefs, snap.mpc.capacity.status,
    snap.mpc.bandit.status, snap.alignmentBrief, snap.truncated,
  ]).toEqual([false, 'unknown', 'unknown', null, false]);
  expect(snap.mpc.capacity.weekly_hours[0]!.high - snap.mpc.capacity.weekly_hours[0]!.low).toBeGreaterThan(4);
  expect(snap.mpc.trajectories[0]).toMatchObject({ goal_id: g0, status: 'unknown', p_on_track: null });
  expect(snap.mpc.risk_ranking[0]).toMatchObject({ concept_id: c0, belief_state: 'unknown' });
});

studioPgTest('MAN-681 断档 4 天零愧疚重排、服务端绑定红灯确认、防重放/版本/纪元与 C6 配额', async db => {
  const { hub, periph, goalId, triageId } = await seedDriftScenario(db, 'd2-s1');
  await withSandbox(db, async sb => {
    const snap = await sb.evaluate({ seed: 101 });
    expect(snap.horizon).toMatchObject({
      inactiveDays: 4, rescheduleMode: 'silent_smooth', guiltFree: true, overdueCount: 0, overdueBadges: [],
    });
    expect(snap.horizon.nextSteps.length).toBeGreaterThanOrEqual(1);
    expect(snap.horizon.nextSteps.length).toBeLessThanOrEqual(2);
    expect(snap.mpc.risk_ranking[0]).toMatchObject({ concept_id: hub, role: 'bottleneck_hub' });
    expect(snap.mpc.risk_ranking.find(r => r.concept_id === periph)?.role).toBe('peripheral_detail');
    expect(snap.greenLightPrep.preparedCandidates.some(p => p.conceptId === periph)).toBe(true);
    expect(snap.greenLightPrep.waitTransferInquiries[0])
      .toMatchObject({ conceptId: hub, probeDelaysDays: [7, 14], action: 'wait' });

    const brief = snap.alignmentBrief!;
    expect(brief).toMatchObject({ autonomyColor: 'red', autonomyLevel: 3, estimatedDecisionSeconds: 10 });
    const readType = (type: string) => studioHost(db).snapshot(tx =>
      readObjectCatalog(tx, { types: [type], purpose: 'storage', limit: 8 }));
    expect(await readType('plan.triagePolicy')).toHaveLength(0);

    const baseConfirm = { briefId: brief.briefId, optionId: 'triage_peripheral' as const, confirmed: true };
    for (const [input, expected] of [
      [{ ...baseConfirm, confirmed: false }, { status: 400, responseCode: 'confirmation_required' }],
      [{ ...baseConfirm, briefId: 'drift:forged:2026-05-10' }, { status: 409, responseCode: 'brief_mismatch' }],
      [{ ...baseConfirm, optionId: 'nonexistent_option' as never }, { status: 400, responseCode: 'invalid_option' }],
      [{ ...baseConfirm, expectedRevs: { triage: 99 } }, { status: 409, responseCode: 'revision_conflict' }],
      [{ ...baseConfirm, expectedEpochs: { triage: '999999' } }, { status: 409, responseCode: 'revision_conflict' }],
    ] as const) {
      await expect(sb.confirmAlignment(input, { evalOptions: { seed: 101 } })).rejects.toMatchObject(expected);
    }
    for (const smuggled of [
      { actor: 'companion' }, { now: '2026-01-01T00:00:00.000Z' },
      { goalUpdate: { id: goalId, expectedRev: 1, status: 'paused' } },
      { triageUpdate: { scopeId: 'core-scope', tier: 'parked' } }, { campaignUpdate: { weeklyAvailableHours: 1 } },
    ]) {
      await expect(sb.confirmAlignmentFromHttp({ ...baseConfirm, ...smuggled }))
        .rejects.toMatchObject({ status: 400, responseCode: 'invalid_field' });
    }

    const aiRes = await sb.confirmAlignment(baseConfirm, { actor: 'companion', evalOptions: { seed: 101 } });
    expect(aiRes).toMatchObject({ committed: false, proposedOnly: true, wroteCount: 0 });
    expect(await readType('plan.triagePolicy')).toHaveLength(0);
    expect((await studioHost(db).snapshot(tx => listPendingProposals(tx))).rows.length).toBeGreaterThanOrEqual(1);

    const committed = await sb.confirmAlignmentFromHttp({
      ...baseConfirm, requestId: 'req-confirm-1',
      expectedRevs: { decision: null, triage: null }, expectedEpochs: { decision: null, triage: null },
    });
    expect(committed).toMatchObject({ committed: true, proposedOnly: false, wroteCount: 2 });
    expect((await readType('plan.triagePolicy'))[0]!.id).toBe(triageId);
    expect((await readType('activity.studyGoal'))[0]!.data).toMatchObject({ status: 'active' });

    expect(await sb.confirmAlignmentFromHttp({ ...baseConfirm, requestId: 'req-confirm-1' }))
      .toMatchObject({ committed: true, wroteCount: 2 });
    await expect(sb.confirmAlignmentFromHttp({ ...baseConfirm, requestId: 'req-confirm-2' }))
      .rejects.toMatchObject({ status: 409, responseCode: 'already_exists' });

    const decRows = await readType('plan.alignmentDecision');
    const strat = extractStrategicStateFromFacts(
      decRows.map(r => ({ id: r.id, type: r.type, data: r.data as Record<string, unknown> })), [],
    );
    expect(strat.dismissedInflectionIds).toContain(brief.briefId);
    expect(strat.shownCountThisYear).toBe(0);
    expect((await sb.evaluate({ seed: 101 })).alignmentBrief).toBeNull();
  });
});

studioPgTest('MAN-681 S4/S5/S8/C2/C7 隐私传递污点、推导复核、截止过滤、活动折叠与冒号保留', async db => {
  const [
    allowed, undone, deferred, reopened, colonTarget, storageOnly, heldConcept, retractedConcept, erasedConcept,
    erasedPaper, archivedConcept, curiosityConcept, turnOnlyConcept, futureConcept, offeringId, laterOffId,
    reopenOffId, inactiveOffId, dirReopen, supersededClaimId,
  ] = mapIds([
    'ok', 'undo', 'later', 'reopen', 'colon', 'storage', 'held', 'ret', 'erase', 'erased-paper', 'arch', 'cur',
    'to', 'future', 'off-ok', 'off-later', 'off-reopen', 'off-inact', 'dir-reopen', 'claim-old',
  ], k => factId(stableId('d2-p', k)));
  const planRevision = stableId('plan-rev');
  const todayAct = (id: FactId, directiveId: string, reopenAt: number | null = null) =>
    ({ surface: 'today', id, revision: 1, planRevision, directiveId, reopenAt });

  await seedStudioFacts(db, [
    cRow(allowed, '获准概念一', { scopeId: 'ok-s1', examWeight: 2.0 }),
    cRow(undone, '撤销概念', { scopeId: 'ok-s-undo', examWeight: 1.8 }),
    cRow(deferred, '延后概念', { scopeId: 'ok-s-later', examWeight: 1.6 }),
    cRow(reopened, '复开概念', { scopeId: 'ok-s-reopen', examWeight: 1.7 }),
    cRow(colonTarget, '冒号意图概念', { scopeId: 'ok:colon:s', examWeight: 1.9 }),
    cRow(storageOnly, '仅存储机密', { scopeId: 's-priv' }, STORE),
    cRow(heldConcept, '暂缓敏感概念', { scopeId: 's-held' }),
    holdRow('d2-p-hold-rec', heldConcept),
    cRow(retractedConcept, '已撤权概念', { scopeId: 's-ret' }),
    cRow(erasedConcept, '已擦除概念', { scopeId: 's-erase' }),
    [erasedPaper, 'activity.workbookPaper', {
      title: '已擦除试卷', materialId: null, savedAt: '2026-05-01T00:00:00.000Z', questions: [],
    }, TEACH],
    attRow(factId(stableId('d2-att-tainted')), '2026-05-08T10:00:00.000Z', 60, TEACH, { paperId: erasedPaper }),
    cRow(archivedConcept, '已归档概念', { scopeId: 's-arch', archived: true }),
    [factId(stableId('d2-disabled-rule')), 'plan.rule', {
      kind: 'exam', title: '停用考试', date: '2026-05-20', scope: [], weights: [], enabled: false,
    }, STORE],
    cRow(curiosityConcept, '好奇心旷野', { scopeId: 's-cur', curiosityWilderness: true }, [...TEACH, 'curiosity']),
    cRow(turnOnlyConcept, '仅本轮概念', { scopeId: 's-to', turnOnly: true },
      [...TEACH, turnOnlyPurpose(stableId('turn-1'))]),
    cRow(futureConcept, '未来概念', { scopeId: 's-fut', createdAt: '2026-05-12T00:00:00.000Z' }),
    offRow(offeringId, allowed, 'practice:ok-s1'),
    offRow(inactiveOffId, reopened, 'practice:ok-s-reopen', 'withdrawn'),
    actRow('d2-p-dismiss-act', 'reject', '2026-05-09T12:00:00.000Z', todayAct(offeringId, stableId('dir-1'))),
    offRow(laterOffId, deferred, 'practice:ok-s-later'),
    actRow('d2-p-later-act', 'later', '2026-05-09T12:00:00.000Z',
      todayAct(laterOffId, stableId('dir-later'), Date.parse('2026-05-11T12:00:00.000Z'))),
    offRow(reopenOffId, reopened, 'practice:ok-s-reopen'),
    actRow('d2-p-rej-reopen', 'reject', '2026-05-09T10:00:00.000Z', todayAct(reopenOffId, dirReopen)),
    actRow('d2-p-undo-reopen', 'undo', '2026-05-09T11:00:00.000Z', { directiveId: dirReopen }),
    actRow('d2-p-future-rej', 'reject', '2026-05-15T12:00:00.000Z', todayAct(reopenOffId, stableId('dir-fut'))),
    ...refusalRows(reopened, 'practice:ok-s-reopen', supersededClaimId, factId(stableId('d2-claim-new')),
      '2026-05-09T12:00:00.000Z', '先不练复开概念'),
    [factId(stableId('d2-colon-dec')), 'plan.alignmentDecision', {
      briefId: 'drift:colon:2026-05-09', decision: 'dismiss', decidedAt: '2026-05-09T12:00:00.000Z',
      tombstoneKey: `dismiss:${colonTarget}:practice:ok:colon:s`,
    }, STORE],
  ]);

  const planMod = await studioModule('plan');
  const createRuleCmd = commandId(stableId('d2-orig-undo-cmd'));
  await studioHost(db).boundHandler([planMod], createStudioCommandHooks())({
    id: createRuleCmd, actor: 'learner', purpose: 'storage', type: 'plan.saveRule',
    input: {
      id: factId(stableId('d2-undo-lock-rule')), expectedRev: null,
      data: { kind: 'lock', date: '2026-05-09', activityId: undone },
    },
  });
  await undoCommand(db, {
    learner: studioLearner, commandId: createRuleCmd, requestId: 'd2-real-undo-1', actor: 'learner',
  });

  await seedCognition(db, [heldConcept], [
    { kc_id: reopened, state: 'observed', probability: 0.99, stability_days: 30, r_now: 0.99 },
  ], 'tainted-cog');
  await seedSlotForWitnesses(db, [allowed], ['d2-lift', 'lift-no-target'], 'lift-no-target',
    'learner.interventionLift', 'learner/intervention-lift@2', { summary: { meanLift: 0.9 } });
  await seedSlotForWitnesses(db, [storageOnly], ['d2-lift', 'lift-storage-input'], 'lift-storage-input',
    'learner.interventionLift', 'learner/intervention-lift@2', { targetId: reopened, summary: { meanLift: 0.9 } },
    'storage');

  await mutateFactAccess(db, retractedConcept, { retract: true });
  for (const target of [erasedConcept, erasedPaper]) await eraseFact(db, 'd2-erase', target);

  const snap = await withSandbox(db, sb => sb.evaluate({ seed: 99 }));
  expectNoLeaks(snap, [
    storageOnly, heldConcept, retractedConcept, erasedConcept, archivedConcept, curiosityConcept, turnOnlyConcept,
    futureConcept, '仅存储机密', '暂缓敏感概念', '已撤权概念', '已擦除概念', '已归档概念', '好奇心旷野', '仅本轮概念', '未来概念',
  ]);

  expect(snap.mpc.capacity.observed_active_days).toBe(0);
  expect(snap.mpc.risk_ranking.find(r => r.concept_id === reopened)?.belief_state).toBe('unknown');
  expect(snap.mpc.bandit.arms.every(a => a.target_id !== 'global')).toBe(true);

  const nonWait = (s: typeof snap, id: FactId) =>
    s.mpc.bandit.arms.filter(a => a.target_id === id && a.action_kind !== 'wait');
  for (const id of [allowed, undone, colonTarget, deferred]) {
    const arms = nonWait(snap, id);
    expect(arms.length).toBeGreaterThanOrEqual(1);
    expect(arms.every(a => a.suppressed_by_tombstone)).toBe(true);
  }
  const reopenedArms = nonWait(snap, reopened);
  expect(reopenedArms.length).toBeGreaterThanOrEqual(1);
  expect(reopenedArms.every(a => !a.suppressed_by_tombstone)).toBe(true);
  expect(snap.horizon.nextSteps.some(s => s.conceptId === reopened)).toBe(true);

  const afterLater = await withSandbox(db, sb => sb.evaluate({ seed: 99 }), '2026-05-12T12:00:00.000Z');
  expect(nonWait(afterLater, deferred).every(a => !a.suppressed_by_tombstone)).toBe(true);
});

studioPgTest('MAN-681 S2暂缓写入阻断、S3安心暂停静默、S6截断降级与S7结果集契约校验', async db => {
  const { goalId, triageId } = await seedDriftScenario(db, 'd2-guard');
  await seedStudioFacts(db, [[
    factId(stableId('care-pause', studioLearner)), 'companion.carePause',
    { active: true, startedAt: '2026-05-10T00:00:00.000Z', expiresAt: '2026-05-11T00:00:00.000Z' }, STORE,
  ]]);
  await withSandbox(db, async sb => {
    const paused = await sb.evaluate({ seed: 42 });
    expect([paused.carePaused, paused.alignmentBrief, paused.horizon.nextSteps, paused.mpc.bandit.arms])
      .toEqual([true, null, [], []]);
    await expect(sb.confirmAlignment({
      briefId: `drift:${goalId}:2026-05-10`, optionId: 'triage_peripheral', confirmed: true,
    })).rejects.toMatchObject({ status: 409, responseCode: 'care_paused' });
  });

  const nextNow = '2026-05-11T12:00:00.000Z';
  const resumed = await withSandbox(db, sb => sb.evaluate({ seed: 42 }), nextNow);
  expect(resumed.carePaused).toBe(false);
  expect(resumed.alignmentBrief).not.toBeNull();

  const validMpc = resumed.mpc;
  const fakeInput: LongHorizonMpcInput = {
    as_of: validMpc.as_of, seed: validMpc.seed, horizon_weeks: validMpc.capacity.weekly_hours.length,
    rolling_load: { days: [], inactive_days: 0, declared_weekly_hours: null, compressed: false },
    goals: [{
      goal_id: goalId, title: 'g', deadline_at: null, target_mastery: 0.8, concept_ids: [], priority_weight: 1,
    }],
    concepts: validMpc.risk_ranking.map(r => ({
      concept_id: r.concept_id, scope_id: r.scope_id, belief_state: 'unknown' as const,
      mastery_prob: null, stability_days: null, retrievability: null, exam_weight: 1,
      est_first_study_hours: 2, fire_compression_factor: 1, variant_count: 0,
      has_minefield_block: false, unverified_external_notes: 0, stubborn_error_count: 0,
      triage_tier: 'core' as const, campaign_enter_days: null,
    })),
    edges: [], bandit_observations: [], tombstones: [],
    bandit_candidates: validMpc.bandit.arms.map(a => ({
      candidate_id: a.candidate_id, action_kind: a.action_kind, target_id: a.target_id,
      intent_key: a.intent_key, context_bucket: a.context_bucket, cost_minutes: 8, intrusion_cost: 0.1,
    })),
  };
  expect(isLongHorizonMpcResult(validMpc, fakeInput)).toBe(true);
  expect(isLongHorizonMpcResult(
    { ...validMpc, trajectories: [{ ...validMpc.trajectories[0]!, goal_id: 'forged-goal' }] }, fakeInput,
  )).toBe(false);
  expect(isLongHorizonMpcResult(
    { ...validMpc, bandit: { ...validMpc.bandit, selected_candidate_id: 'forged-cand' } }, fakeInput,
  )).toBe(false);
  expect(isLongHorizonMpcInput({
    ...fakeInput,
    rolling_load: {
      ...fakeInput.rolling_load,
      days: [{
        day: '2026-05-01', active_minutes: 10, completed_items: 6, total_items: 8, skipped_items: 4,
        help_events: 0, late_night: false, empty_session: false,
      }],
    },
  })).toBe(false);

  const confirmArg: ConfirmAlignmentInput = {
    briefId: resumed.alignmentBrief!.briefId, optionId: 'triage_peripheral', confirmed: true,
  };
  await seedStudioFacts(db, [holdRow('d2-hold-triage', triageId)]);
  await withSandbox(db, async sb => {
    await expect(sb.confirmAlignment(confirmArg)).rejects.toMatchObject({ status: 409, responseCode: 'memory_held' });
  }, nextNow);

  await seedStudioFacts(db, Array.from({ length: 65 }, (_, i): StudioFactSeed => [
    factId(stableId('d2-trunc-rule', String(i))), 'plan.rule',
    { kind: 'rest', date: `2026-06-${String((i % 28) + 1).padStart(2, '0')}` }, STORE,
  ]));
  await withSandbox(db, async sb => {
    const trunc = await sb.evaluate({ seed: 42 });
    expect([trunc.truncated, trunc.alignmentBrief, trunc.horizon.nextSteps]).toEqual([true, null, []]);
    expect(trunc.truncationReasons).toContain('plan_rows_truncated');
    await expect(sb.confirmAlignment(confirmArg))
      .rejects.toMatchObject({ status: 409, responseCode: 'safety_history_truncated' });
  }, nextNow);
});

studioPgTest('MAN-681 R2回归：C1退场offering墓碑、C2三跳BFS污点与S3未来forget隔离', async db => {
  const [c1Target, s3Target, c1OldOff, c1NewOff, s3RefusalId, erasedSrc, extMat, extPaper] = mapIds([
    'c1', 's3', 'c1-old', 'c1-new', 's3-ref', 'src3', 'mat3', 'pap3',
  ], k => factId(stableId('d2-r2', k)));
  await seedStudioFacts(db, [
    cRow(c1Target, '退场拒绝概念', { scopeId: 'r2-c1', examWeight: 2.0 }),
    cRow(s3Target, '未来遗忘概念', { scopeId: 'r2-s3', examWeight: 1.8 }),
    offRow(c1OldOff, c1Target, 'practice:r2-c1', 'withdrawn'),
    offRow(c1NewOff, c1Target, 'practice:r2-c1'),
    actRow('d2-r2-c1-rej', 'reject', '2026-05-09T12:00:00.000Z', {
      surface: 'today', id: c1OldOff, revision: 1, planRevision: stableId('plan-r2'),
      directiveId: stableId('dir-r2-c1'), reopenAt: null,
    }),
    ...refusalRows(s3Target, 'practice:r2-s3', s3RefusalId, factId(stableId('d2-r2-s3-fgt')),
      '2026-05-15T00:00:00.000Z', '暂不推荐未来遗忘概念'),
    [erasedSrc, 'capture.source', { title: '三跳来源' }, TEACH],
    [extMat, 'capture.intakeDocument', { sourceId: erasedSrc }, TEACH],
    [extPaper, 'activity.workbookPaper', {
      title: '三跳试卷', materialId: extMat, savedAt: '2026-05-01T00:00:00.000Z', questions: [],
    }, TEACH],
    attRow(factId(stableId('d2-r2-att3')), '2026-05-08T10:00:00.000Z', 55, TEACH, { paperId: extPaper }),
  ]);
  await eraseFact(db, 'd2-r2-erase-src3', erasedSrc);

  const snap = await withSandbox(db, sb => sb.evaluate({ seed: 77 }));
  expect(snap.mpc.capacity.observed_active_days).toBe(0);
  expect(JSON.stringify(snap)).not.toContain(erasedSrc);
  for (const tid of [c1Target, s3Target]) {
    const arms = snap.mpc.bandit.arms.filter(a => a.target_id === tid && a.action_kind !== 'wait');
    expect(arms.length).toBeGreaterThanOrEqual(1);
    expect(arms.every(a => a.suppressed_by_tombstone && a.cooled)).toBe(true);
  }
  expect(snap.mpc.bandit.arms.find(a => a.target_id === c1Target && a.action_kind === 'micro_practice')!
    .posterior_lift_mean).toBeLessThan(0);
  expect(snap.horizon.nextSteps.filter(s => s.actionKind !== 'wait')).toEqual([]);

  const afterForget = await withSandbox(db, sb => sb.evaluate({ seed: 77 }), '2026-05-16T12:00:00.000Z');
  const s3Later = afterForget.mpc.bandit.arms.filter(a => a.target_id === s3Target && a.action_kind !== 'wait');
  expect(s3Later.length).toBeGreaterThanOrEqual(1);
  expect(s3Later.every(a => !a.suppressed_by_tombstone)).toBe(true);
});

studioPgTest('MAN-681 R2回归：S1未界定拒绝fail-closed与S2重放态/暂缓/擦除/目标校验', async db => {
  const { child1, child2 } = await seedDriftScenario(db, 'd2-r2-s');
  const brief = (await withSandbox(db, sb => sb.evaluate({ seed: 101 }))).alignmentBrief!;
  const badRefusalId = factId(stableId('d2-r2-bad-ref'));

  await seedStudioFacts(db, [
    [badRefusalId, 'companion.claim', { version: 1, category: 'refusal', broken: true }, STORE],
  ]);
  await withSandbox(db, async sb => {
    const blocked = await sb.evaluate({ seed: 101 });
    expect([
      blocked.alignmentBrief, blocked.horizon.nextSteps, blocked.greenLightPrep.preparedCandidates,
      blocked.greenLightPrep.waitTransferInquiries, blocked.mpc.bandit.arms,
    ]).toEqual([null, [], [], [], []]);
    await expect(sb.confirmAlignment(
      { briefId: brief.briefId, optionId: 'triage_peripheral', confirmed: true }, { evalOptions: { seed: 101 } },
    )).rejects.toMatchObject({ status: 409, responseCode: 'unscoped_refusal_active' });
  });
  await eraseFact(db, 'd2-r2-erase-badref', badRefusalId);

  await withSandbox(db, async sb => {
    const req = {
      briefId: brief.briefId, optionId: 'triage_peripheral' as const, confirmed: true, requestId: 'req-r2-undo',
    };
    expect(await sb.confirmAlignmentFromHttp(req)).toMatchObject({ committed: true, wroteCount: 2 });
    await undoCommand(db, {
      learner: studioLearner, commandId: commandId(stableId('plan.confirmAlignmentDecision', 'req-r2-undo')),
      requestId: 'undo-r2-s2', actor: 'learner',
    });
    await expect(sb.confirmAlignmentFromHttp(req))
      .rejects.toMatchObject({ status: 409, responseCode: 'command_already_undone' });
  });

  const nextNow = '2026-05-11T12:00:00.000Z';
  const brief2 = (await withSandbox(db, sb => sb.evaluate({ seed: 101 }), nextNow)).alignmentBrief!;
  const decId2 = factId(stableId('decision', studioLearner, brief2.briefId));
  const holdDecId = factId(stableId('d2-r2-hold-dec'));
  await withSandbox(db, async sb => {
    const req2 = {
      briefId: brief2.briefId, optionId: 'rebalance_weekly_cap' as const, confirmed: true, requestId: 'req-r2-hold',
    };
    expect(await sb.confirmAlignmentFromHttp(req2)).toMatchObject({ committed: true, wroteCount: 2 });
    await seedStudioFacts(db, [holdSeed(holdDecId, decId2)]);
    await expect(sb.confirmAlignmentFromHttp(req2)).rejects.toMatchObject({ status: 409, responseCode: 'memory_held' });
    await eraseFact(db, 'd2-r2-erase-holddec', holdDecId);
    await eraseFact(db, 'd2-r2-erase-dec2', decId2);
    await expect(sb.confirmAlignmentFromHttp(req2))
      .rejects.toMatchObject({ status: 410, responseCode: 'fact_tombstoned' });
  }, nextNow);

  await seedStudioFacts(db, [holdRow('d2-r2-hold-c1', child1)]);
  await eraseFact(db, 'd2-r2-erase-c2', child2);
  const planMod = await studioModule('plan');
  const runDirect = (idSuffix: string, target: FactId) =>
    studioHost(db).boundHandler([planMod], createStudioCommandHooks())({
    id: commandId(stableId('d2-r2-direct', idSuffix)), actor: 'learner', purpose: 'storage',
    type: 'plan.confirmAlignmentDecision',
    input: {
      id: factId(stableId('d2-r2-direct-dec', idSuffix)), expectedRev: null, expectedAccessEpoch: null,
      briefId: `drift:${idSuffix}:2026-05-10`, optionId: 'dismiss', confirmed: true, now: NOW,
      tombstoneTargetId: target,
    },
  });
  await expect(runDirect('held', child1)).rejects.toMatchObject({ kind: 'purpose_write_denied' });
  await expect(runDirect('tomb', child2)).rejects.toThrow(/does not exist/);
});

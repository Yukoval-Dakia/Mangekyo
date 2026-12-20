import { expect } from 'vitest';
import {
  commandId, derivationId, eraseOriginal, factId, listPendingProposals, readObjectCatalog,
  storeSettledValue, turnOnlyPurpose, undoCommand,
  type Db, type DbTransaction, type FactId, type JsonObject, type Tick,
} from '@mangekyo/kernel/host-api';
import {
  createPythonDeriverHost, isLongHorizonMpcInput, isLongHorizonMpcResult,
  type LongHorizonMpcInput,
} from '@mangekyo/python-deriver';
import { extractStrategicStateFromFacts } from '@mangekyo/module-plan/views/strategic-alignment';
import { mutateFactAccess, seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, storageRead, studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { openLongHorizonSandbox, type ConfirmAlignmentInput } from '../long-horizon-sandbox.ts';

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
  db: Db,
  witnessIds: readonly FactId[],
  beliefs: readonly { kc_id: string; state: 'observed' | 'prior_belief' | 'unknown';
    probability?: number; stability_days?: number; r_now?: number }[],
  slotKey = 'learner-default',
  purpose = 'teaching',
) {
  await write(db, async (tx, tick) => {
    const inputs = await Promise.all(witnessIds.map(async id => {
      const snap = await storageRead(tx).fact(id, { mode: 'following' });
      return {
        kind: 'fact' as const, mode: 'following' as const,
        id: snap.ref.id, rev: snap.ref.rev, accessEpoch: snap.accessEpoch,
      };
    }));
    await storeSettledValue(tx, tick, {
      kind: 'publish', id: derivationId(stableId('d2-cog', slotKey, NOW)), previous: null,
      key: slotKey, slotType: 'learner.cognition', deriver: 'learner/cognition@6.1',
      scope: {},
      value: {
        kind: 'value',
        value: {
          method_version: 'cognition@6.1', state: 'known', state_vector: [],
          uncertainty: { kind: 'interval', low: 0.4, high: 0.6 },
          ranked_candidates: [], anomalies: [], beliefs_v2: beliefs,
        },
      },
      manifest: { version: 1, learner: studioLearner, purpose, gatherTick: tick, inputs },
    }, { onSlotChanged: async () => {} });
  });
}

async function seedLift(
  db: Db,
  witnessIds: readonly FactId[],
  slotKey: string,
  val: JsonObject,
  purpose = 'teaching',
) {
  await write(db, async (tx, tick) => {
    const inputs = await Promise.all(witnessIds.map(async id => {
      const snap = await storageRead(tx).fact(id, { mode: 'following' });
      return {
        kind: 'fact' as const, mode: 'following' as const,
        id: snap.ref.id, rev: snap.ref.rev, accessEpoch: snap.accessEpoch,
      };
    }));
    await storeSettledValue(tx, tick, {
      kind: 'publish', id: derivationId(stableId('d2-lift', slotKey)), previous: null,
      key: slotKey, slotType: 'learner.interventionLift', deriver: 'learner/intervention-lift@2',
      scope: {}, value: { kind: 'value', value: val },
      manifest: { version: 1, learner: studioLearner, purpose, gatherTick: tick, inputs },
    }, { onSlotChanged: async () => {} });
  });
}

async function withSandbox<T>(
  db: Db,
  run: (sb: ReturnType<typeof openLongHorizonSandbox>) => Promise<T>,
  now = NOW,
) {
  const pythonHost = createPythonDeriverHost({ maxWorkers: 1 });
  try {
    return await run(openLongHorizonSandbox(db, { pythonHost, now: () => now }));
  } finally {
    await pythonHost.close();
  }
}

async function seedDriftScenario(db: Db, prefix: string) {
  const hub = factId(stableId(prefix, 'hub'));
  const child1 = factId(stableId(prefix, 'child1'));
  const child2 = factId(stableId(prefix, 'child2'));
  const periph = factId(stableId(prefix, 'periph'));
  const goalId = factId(stableId(prefix, 'goal'));
  const examId = factId(stableId(prefix, 'exam'));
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
    await seedStudioFact(tx, tick, factId(stableId(prefix, 'e1')), 'content.knowledgeEdge', {
      kind: 'prereq_of', from: { id: hub }, to: { id: child1 }, weight: 0.9,
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, factId(stableId(prefix, 'e2')), 'content.knowledgeEdge', {
      kind: 'prereq_of', from: { id: hub }, to: { id: child2 }, weight: 0.9,
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, factId(stableId(prefix, 'mis')), 'learner.misconception', {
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
    for (const [idx, day] of [
      '2026-04-30', '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-06',
    ].entries()) {
      await seedAttempt(tx, tick, factId(stableId(prefix, 'att', String(idx))), `${day}T10:00:00.000Z`, 45);
    }
  });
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
  expect(snap.truncated).toBe(false);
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
    expect(snap.greenLightPrep.waitTransferInquiries[0]).toMatchObject({
      conceptId: hub, probeDelaysDays: [7, 14], action: 'wait',
    });

    const brief = snap.alignmentBrief!;
    expect(brief).toMatchObject({ autonomyColor: 'red', autonomyLevel: 3, estimatedDecisionSeconds: 10 });
    const readTriage = () => studioHost(db).snapshot(tx =>
      readObjectCatalog(tx, { types: ['plan.triagePolicy'], purpose: 'storage', limit: 8 }));
    expect(await readTriage()).toHaveLength(0);

    // S1: unconfirmed, forged actor/now/mutation payloads, mismatched brief/option all rejected.
    await expect(sb.confirmAlignment({
      briefId: brief.briefId, optionId: 'triage_peripheral', confirmed: false,
    })).rejects.toMatchObject({ status: 400, responseCode: 'confirmation_required' });
    for (const smuggled of [
      { actor: 'companion' }, { now: '2026-01-01T00:00:00.000Z' },
      { goalUpdate: { id: goalId, expectedRev: 1, status: 'paused' } },
      { triageUpdate: { scopeId: 'core-scope', tier: 'parked' } },
      { campaignUpdate: { weeklyAvailableHours: 1 } },
    ]) {
      await expect(sb.confirmAlignmentFromHttp({
        briefId: brief.briefId, optionId: 'triage_peripheral', confirmed: true, ...smuggled,
      })).rejects.toMatchObject({ status: 400, responseCode: 'invalid_field' });
    }
    await expect(sb.confirmAlignment({
      briefId: 'drift:forged:2026-05-10', optionId: 'triage_peripheral', confirmed: true,
    })).rejects.toMatchObject({ status: 409, responseCode: 'brief_mismatch' });
    await expect(sb.confirmAlignment({
      briefId: brief.briefId, optionId: 'nonexistent_option', confirmed: true,
    })).rejects.toMatchObject({ status: 400, responseCode: 'invalid_option' });

    // S2: stale expectedRev / expectedAccessEpoch rejected before commit.
    await expect(sb.confirmAlignment({
      briefId: brief.briefId, optionId: 'triage_peripheral', confirmed: true,
      expectedRevs: { triage: 99 },
    }, { evalOptions: { seed: 101 } })).rejects.toMatchObject({ status: 409, responseCode: 'revision_conflict' });
    await expect(sb.confirmAlignment({
      briefId: brief.briefId, optionId: 'triage_peripheral', confirmed: true,
      expectedEpochs: { triage: '999999' },
    }, { evalOptions: { seed: 101 } })).rejects.toMatchObject({ status: 409, responseCode: 'revision_conflict' });

    // Companion actor intercepted to pending proposal without mutating triage/goal.
    const aiRes = await sb.confirmAlignment({
      briefId: brief.briefId, optionId: 'triage_peripheral', confirmed: true,
    }, { actor: 'companion', evalOptions: { seed: 101 } });
    expect(aiRes).toMatchObject({ committed: false, proposedOnly: true, wroteCount: 0 });
    expect(await readTriage()).toHaveLength(0);
    expect((await studioHost(db).snapshot(tx => listPendingProposals(tx))).rows.length).toBeGreaterThanOrEqual(1);

    // Server-derived commit writes ONLY decision + triagePolicy (never smuggles goalUpdate).
    const committed = await sb.confirmAlignmentFromHttp({
      briefId: brief.briefId, optionId: 'triage_peripheral', confirmed: true, requestId: 'req-confirm-1',
      expectedRevs: { decision: null, triage: null }, expectedEpochs: { decision: null, triage: null },
    });
    expect(committed).toMatchObject({ committed: true, proposedOnly: false, wroteCount: 2 });
    expect((await readTriage())[0]!.id).toBe(triageId);
    const savedGoal = await studioHost(db).snapshot(tx =>
      readObjectCatalog(tx, { types: ['activity.studyGoal'], purpose: 'storage', limit: 8 }));
    expect(savedGoal[0]!.data).toMatchObject({ status: 'active' });

    // S2 anti-replay: same requestId is idempotent; new requestId or direct command is rejected.
    expect(await sb.confirmAlignmentFromHttp({
      briefId: brief.briefId, optionId: 'triage_peripheral', confirmed: true, requestId: 'req-confirm-1',
    })).toMatchObject({ committed: true, wroteCount: 2 });
    await expect(sb.confirmAlignmentFromHttp({
      briefId: brief.briefId, optionId: 'triage_peripheral', confirmed: true, requestId: 'req-confirm-2',
    })).rejects.toMatchObject({ status: 409, responseCode: 'already_exists' });

    // C6: long_horizon_drift does not consume yearly strategic inflection quota.
    const decRows = await studioHost(db).snapshot(tx =>
      readObjectCatalog(tx, { types: ['plan.alignmentDecision'], purpose: 'storage', limit: 8 }));
    const strat = extractStrategicStateFromFacts(
      decRows.map(r => ({ id: r.id, type: r.type, data: r.data as Record<string, unknown> })), [],
    );
    expect(strat.dismissedInflectionIds).toContain(brief.briefId);
    expect(strat.shownCountThisYear).toBe(0);
    expect((await sb.evaluate({ seed: 101 })).alignmentBrief).toBeNull();
  });
});

studioPgTest('MAN-681 S4/S5/S8/C2/C7 隐私传递污点、推导复核、截止过滤、活动折叠与冒号保留', async db => {
  const allowed = factId(stableId('d2-p-ok'));
  const undone = factId(stableId('d2-p-undo'));
  const deferred = factId(stableId('d2-p-later'));
  const reopened = factId(stableId('d2-p-reopen'));
  const colonTarget = factId(stableId('d2-p-colon'));
  const storageOnly = factId(stableId('d2-p-storage'));
  const heldConcept = factId(stableId('d2-p-held'));
  const retractedConcept = factId(stableId('d2-p-ret'));
  const erasedConcept = factId(stableId('d2-p-erase'));
  const erasedPaper = factId(stableId('d2-p-erased-paper'));
  const archivedConcept = factId(stableId('d2-p-arch'));
  const curiosityConcept = factId(stableId('d2-p-cur'));
  const turnOnlyConcept = factId(stableId('d2-p-to'));
  const futureConcept = factId(stableId('d2-p-future'));
  const offeringId = factId(stableId('d2-p-off-ok'));
  const laterOffId = factId(stableId('d2-p-off-later'));
  const reopenOffId = factId(stableId('d2-p-off-reopen'));
  const inactiveOffId = factId(stableId('d2-p-off-inact'));
  const dirReopen = factId(stableId('d2-dir-reopen'));
  const supersededClaimId = factId(stableId('d2-claim-old'));

  await write(db, async (tx, tick) => {
    await seedConcept(tx, tick, allowed, '获准概念一', { scopeId: 'ok-s1', examWeight: 2.0 });
    await seedConcept(tx, tick, undone, '撤销概念', { scopeId: 'ok-s-undo', examWeight: 1.8 });
    await seedConcept(tx, tick, deferred, '延后概念', { scopeId: 'ok-s-later', examWeight: 1.6 });
    await seedConcept(tx, tick, reopened, '复开概念', { scopeId: 'ok-s-reopen', examWeight: 1.7 });
    await seedConcept(tx, tick, colonTarget, '冒号意图概念', { scopeId: 'ok:colon:s', examWeight: 1.9 });
    await seedConcept(tx, tick, storageOnly, '仅存储机密', { scopeId: 's-priv' }, ['storage']);
    await seedConcept(tx, tick, heldConcept, '暂缓敏感概念', { scopeId: 's-held' });
    await seedStudioFact(tx, tick, factId(stableId('d2-p-hold-rec')), 'companion.memoryHold', {
      target: heldConcept, held: true,
    }, ['storage']);
    await seedConcept(tx, tick, retractedConcept, '已撤权概念', { scopeId: 's-ret' });
    await seedConcept(tx, tick, erasedConcept, '已擦除概念', { scopeId: 's-erase' });
    await seedStudioFact(tx, tick, erasedPaper, 'activity.workbookPaper', {
      title: '已擦除试卷', materialId: null, savedAt: '2026-05-01T00:00:00.000Z', questions: [],
    }, ['storage', 'teaching']);
    // S5: attempt linked to erasedPaper + archived concept + disabled exam rule + non-active offering.
    await seedAttempt(tx, tick, factId(stableId('d2-att-tainted')), '2026-05-08T10:00:00.000Z', 60,
      ['storage', 'teaching'], { paperId: erasedPaper });
    await seedConcept(tx, tick, archivedConcept, '已归档概念', { scopeId: 's-arch', archived: true });
    await seedStudioFact(tx, tick, factId(stableId('d2-disabled-rule')), 'plan.rule', {
      kind: 'exam', title: '停用考试', date: '2026-05-20', scope: [], weights: [], enabled: false,
    }, ['storage']);
    await seedConcept(tx, tick, curiosityConcept, '好奇心旷野', {
      scopeId: 's-cur', curiosityWilderness: true,
    }, ['storage', 'teaching', 'curiosity']);
    await seedConcept(tx, tick, turnOnlyConcept, '仅本轮概念', {
      scopeId: 's-to', turnOnly: true,
    }, ['storage', 'teaching', turnOnlyPurpose(stableId('turn-1'))]);
    // S8: future concept + future surfaceActivity should be excluded at NOW.
    await seedConcept(tx, tick, futureConcept, '未来概念', {
      scopeId: 's-fut', createdAt: '2026-05-12T00:00:00.000Z',
    });
    await seedStudioFact(tx, tick, offeringId, 'companion.offering', {
      target: allowed, intentKey: 'practice:ok-s1', actionKind: 'micro_practice', status: 'active',
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, inactiveOffId, 'companion.offering', {
      target: reopened, intentKey: 'practice:ok-s-reopen', actionKind: 'micro_practice', status: 'withdrawn',
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, factId(stableId('d2-p-dismiss-act')), 'companion.surfaceActivity', {
      action: 'reject', at: Date.parse('2026-05-09T12:00:00.000Z'),
      digest: stableId('dig-1'), watermark: '0', surface: 'today', id: offeringId,
      revision: 1, planRevision: stableId('plan-rev'), directiveId: stableId('dir-1'), reopenAt: null,
    }, ['storage']);
    // C2: later with future reopenAt suppresses now; reopen/undo cancels reject by directiveId.
    await seedStudioFact(tx, tick, laterOffId, 'companion.offering', {
      target: deferred, intentKey: 'practice:ok-s-later', actionKind: 'micro_practice', status: 'active',
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, factId(stableId('d2-p-later-act')), 'companion.surfaceActivity', {
      action: 'later', at: Date.parse('2026-05-09T12:00:00.000Z'),
      digest: stableId('dig-later'), watermark: '0', surface: 'today', id: laterOffId,
      revision: 1, planRevision: stableId('plan-rev'), directiveId: stableId('dir-later'),
      reopenAt: Date.parse('2026-05-11T12:00:00.000Z'),
    }, ['storage']);
    await seedStudioFact(tx, tick, reopenOffId, 'companion.offering', {
      target: reopened, intentKey: 'practice:ok-s-reopen', actionKind: 'micro_practice', status: 'active',
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, factId(stableId('d2-p-rej-reopen')), 'companion.surfaceActivity', {
      action: 'reject', at: Date.parse('2026-05-09T10:00:00.000Z'),
      digest: stableId('dig-r1'), watermark: '0', surface: 'today', id: reopenOffId,
      revision: 1, planRevision: stableId('plan-rev'), directiveId: dirReopen, reopenAt: null,
    }, ['storage']);
    await seedStudioFact(tx, tick, factId(stableId('d2-p-undo-reopen')), 'companion.surfaceActivity', {
      action: 'undo', at: Date.parse('2026-05-09T11:00:00.000Z'),
      digest: stableId('dig-r2'), watermark: '0', directiveId: dirReopen,
    }, ['storage']);
    // S8: future reject on `reopened` must NOT suppress at NOW.
    await seedStudioFact(tx, tick, factId(stableId('d2-p-future-rej')), 'companion.surfaceActivity', {
      action: 'reject', at: Date.parse('2026-05-15T12:00:00.000Z'),
      digest: stableId('dig-fut'), watermark: '0', surface: 'today', id: reopenOffId,
      revision: 1, planRevision: stableId('plan-rev'), directiveId: stableId('dir-fut'), reopenAt: null,
    }, ['storage']);
    // S5: superseded refusal claim on `reopened` must NOT suppress `reopened`.
    const reopenRef = { id: reopened, rev: 1, accessEpoch: String(tick) };
    const reopenRefusal = {
      goal: 'g', intent_key: 'practice:ok-s-reopen',
      reopen_condition: { kind: 'learner_request' }, target_ids: [reopened],
    };
    await seedStudioFact(tx, tick, supersededClaimId, 'companion.claim', {
      version: 1, category: 'refusal', action: 'remember', origin: 'learner', authority: 'directive',
      sticky: false, scope: { kind: 'object', object: reopened, basis: [reopenRef] },
      evidence_refs: [], supersedes: null, text: '先不练复开概念', valid_until: null, refusal: reopenRefusal,
    }, ['storage']);
    await seedStudioFact(tx, tick, factId(stableId('d2-claim-new')), 'companion.claim', {
      version: 1, category: 'refusal', action: 'forget', origin: 'learner', authority: 'directive',
      sticky: false, scope: { kind: 'object', object: reopened, basis: [reopenRef] },
      evidence_refs: [], supersedes: { id: supersededClaimId, rev: 1, accessEpoch: String(tick) },
      managed_at: '2026-05-09T12:00:00.000Z', refusal: reopenRefusal,
    }, ['storage']);
    // C7: colon-containing intentKey in alignmentDecision tombstoneKey preserved intact.
    await seedStudioFact(tx, tick, factId(stableId('d2-colon-dec')), 'plan.alignmentDecision', {
      briefId: 'drift:colon:2026-05-09', decision: 'dismiss', decidedAt: '2026-05-09T12:00:00.000Z',
      tombstoneKey: `dismiss:${colonTarget}:practice:ok:colon:s`,
    }, ['storage']);
  });

  // C2: real kernel.undoCommand undoing a plan.saveRule targeting `undone` cools `undone`.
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

  // S4: tainted cognition (held input) and missing-targetId lift (no 'global' fallback) both dropped.
  await seedCognition(db, [heldConcept], [
    { kc_id: reopened, state: 'observed', probability: 0.99, stability_days: 30, r_now: 0.99 },
  ], 'tainted-cog');
  await seedLift(db, [allowed], 'lift-no-target', { summary: { meanLift: 0.9 } });
  await seedLift(db, [storageOnly], 'lift-storage-input', {
    targetId: reopened, summary: { meanLift: 0.9 },
  }, 'storage');

  await mutateFactAccess(db, retractedConcept, { retract: true });
  for (const target of [erasedConcept, erasedPaper]) {
    await eraseOriginal(db, { learner: studioLearner }, {
      actor: 'learner', confirmed: true, requestId: commandId(stableId('d2-erase', target)),
      root: target, expectedRev: 1,
    }, async () => ({ ids: [target], commandTypes: [], hasObject: false }), async () => {});
  }

  const snap = await withSandbox(db, sb => sb.evaluate({ seed: 99 }));
  const serialized = JSON.stringify(snap);
  for (const forbidden of [
    storageOnly, heldConcept, retractedConcept, erasedConcept, archivedConcept,
    curiosityConcept, turnOnlyConcept, futureConcept, '仅存储机密', '暂缓敏感概念',
    '已撤权概念', '已擦除概念', '已归档概念', '好奇心旷野', '仅本轮概念', '未来概念',
  ]) {
    expect(serialized).not.toContain(forbidden);
  }
  // Tainted attempt & tainted cognition & missing-target lift were all excluded.
  expect(snap.mpc.capacity.observed_active_days).toBe(0);
  expect(snap.mpc.risk_ranking.find(r => r.concept_id === reopened)?.belief_state).toBe('unknown');
  expect(snap.mpc.bandit.arms.every(a => a.target_id !== 'global')).toBe(true);

  // Dismissed (`allowed`), undone (`undone`), colon-tombstoned (`colonTarget`), active-later (`deferred`) suppressed.
  for (const id of [allowed, undone, colonTarget, deferred]) {
    const arms = snap.mpc.bandit.arms.filter(a => a.target_id === id && a.action_kind !== 'wait');
    expect(arms.length).toBeGreaterThanOrEqual(1);
    expect(arms.every(a => a.suppressed_by_tombstone)).toBe(true);
  }
  // C2 & S5 & S8: reopened (`reopened`) with cancelled reject + superseded refusal + future reject stays eligible!
  const reopenedArms = snap.mpc.bandit.arms.filter(a => a.target_id === reopened && a.action_kind !== 'wait');
  expect(reopenedArms.length).toBeGreaterThanOrEqual(1);
  expect(reopenedArms.every(a => !a.suppressed_by_tombstone)).toBe(true);
  expect(snap.horizon.nextSteps.some(s => s.conceptId === reopened)).toBe(true);

  // C2: after reopenAt (2026-05-12), `deferred` is NO LONGER suppressed!
  const afterLater = await withSandbox(db, sb => sb.evaluate({ seed: 99 }), '2026-05-12T12:00:00.000Z');
  expect(afterLater.mpc.bandit.arms.filter(a => a.target_id === deferred && a.action_kind !== 'wait')
    .every(a => !a.suppressed_by_tombstone)).toBe(true);
});

studioPgTest('MAN-681 S2暂缓写入阻断、S3安心暂停静默、S6截断降级与S7结果集契约校验', async db => {
  const { goalId, triageId } = await seedDriftScenario(db, 'd2-guard');
  const careId = factId(stableId('care-pause', studioLearner));

  // S3: active carePause returns quiet snapshot and blocks confirmAlignment with 409.
  await write(db, async (tx, tick) => {
    await seedStudioFact(tx, tick, careId, 'companion.carePause', {
      active: true, startedAt: '2026-05-10T00:00:00.000Z', expiresAt: '2026-05-11T00:00:00.000Z',
    }, ['storage']);
  });
  await withSandbox(db, async sb => {
    const paused = await sb.evaluate({ seed: 42 });
    expect(paused.carePaused).toBe(true);
    expect(paused.alignmentBrief).toBeNull();
    expect(paused.horizon.nextSteps).toEqual([]);
    expect(paused.mpc.bandit.arms).toEqual([]);
    await expect(sb.confirmAlignment({
      briefId: `drift:${goalId}:2026-05-10`, optionId: 'triage_peripheral', confirmed: true,
    })).rejects.toMatchObject({ status: 409, responseCode: 'care_paused' });
  });

  // S3 expired carePause resumes normal evaluation.
  const resumed = await withSandbox(db, sb => sb.evaluate({ seed: 42 }), '2026-05-11T12:00:00.000Z');
  expect(resumed.carePaused).toBe(false);
  expect(resumed.alignmentBrief).not.toBeNull();

  // S7 & C4 schema guards reject forged IDs and malformed inputs.
  const validMpc = resumed.mpc;
  const forgedGoal = { ...validMpc, trajectories: [{ ...validMpc.trajectories[0]!, goal_id: 'forged-goal' }] };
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
    edges: [],
    bandit_candidates: validMpc.bandit.arms.map(a => ({
      candidate_id: a.candidate_id, action_kind: a.action_kind, target_id: a.target_id,
      intent_key: a.intent_key, context_bucket: a.context_bucket, cost_minutes: 8, intrusion_cost: 0.1,
    })),
    bandit_observations: [],
    tombstones: [],
  };
  expect(isLongHorizonMpcResult(validMpc, fakeInput)).toBe(true);
  expect(isLongHorizonMpcResult(forgedGoal, fakeInput)).toBe(false);
  expect(isLongHorizonMpcResult({
    ...validMpc, bandit: { ...validMpc.bandit, selected_candidate_id: 'forged-cand' },
  }, fakeInput)).toBe(false);
  expect(isLongHorizonMpcInput({
    ...fakeInput,
    rolling_load: {
      ...fakeInput.rolling_load,
      days: [
        { day: '2026-05-01', active_minutes: 10, completed_items: 6, total_items: 8, skipped_items: 4,
          help_events: 0, late_night: false, empty_session: false },
      ],
    },
  })).toBe(false);

  // S2: memoryHold on triageId rejects confirmAlignment with 409 memory_held.
  const holdRec = factId(stableId('d2-hold-triage'));
  await write(db, async (tx, tick) => {
    await seedStudioFact(tx, tick, holdRec, 'companion.memoryHold', { target: triageId, held: true }, ['storage']);
  });
  await withSandbox(db, async sb => {
    await expect(sb.confirmAlignment({
      briefId: resumed.alignmentBrief!.briefId, optionId: 'triage_peripheral', confirmed: true,
    } as ConfirmAlignmentInput)).rejects.toMatchObject({ status: 409, responseCode: 'memory_held' });
  }, '2026-05-11T12:00:00.000Z');

  // S6: >64 plan rows triggers plan_rows_truncated -> fail-closed degradation & confirm block.
  await write(db, async (tx, tick) => {
    for (let i = 0; i < 65; i += 1) {
      await seedStudioFact(tx, tick, factId(stableId('d2-trunc-rule', String(i))), 'plan.rule', {
        kind: 'rest', date: `2026-06-${String((i % 28) + 1).padStart(2, '0')}`,
      }, ['storage']);
    }
  });
  await withSandbox(db, async sb => {
    const trunc = await sb.evaluate({ seed: 42 });
    expect(trunc.truncated).toBe(true);
    expect(trunc.truncationReasons).toContain('plan_rows_truncated');
    expect(trunc.alignmentBrief).toBeNull();
    expect(trunc.horizon.nextSteps).toEqual([]);
    await expect(sb.confirmAlignment({
      briefId: resumed.alignmentBrief!.briefId, optionId: 'triage_peripheral', confirmed: true,
    })).rejects.toMatchObject({ status: 409, responseCode: 'safety_history_truncated' });
  }, '2026-05-11T12:00:00.000Z');
});

studioPgTest('MAN-681 R2回归：C1退场offering墓碑、C2三跳BFS污点与S3未来forget隔离', async db => {
  const c1Target = factId(stableId('d2-r2-c1'));
  const s3Target = factId(stableId('d2-r2-s3'));
  const c1OldOff = factId(stableId('d2-r2-c1-old'));
  const c1NewOff = factId(stableId('d2-r2-c1-new'));
  const s3RefusalId = factId(stableId('d2-r2-s3-ref'));
  const erasedSrc = factId(stableId('d2-r2-src3'));
  const extMat = factId(stableId('d2-r2-mat3'));
  const extPaper = factId(stableId('d2-r2-pap3'));

  await write(db, async (tx, tick) => {
    await seedConcept(tx, tick, c1Target, '退场拒绝概念', { scopeId: 'r2-c1', examWeight: 2.0 });
    await seedConcept(tx, tick, s3Target, '未来遗忘概念', { scopeId: 'r2-s3', examWeight: 1.8 });
    // C1: withdrawn offering keeps reject tombstone/observation so new active offering cannot re-push.
    await seedStudioFact(tx, tick, c1OldOff, 'companion.offering', {
      target: c1Target, intentKey: 'practice:r2-c1', actionKind: 'micro_practice', status: 'withdrawn',
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, c1NewOff, 'companion.offering', {
      target: c1Target, intentKey: 'practice:r2-c1', actionKind: 'micro_practice', status: 'active',
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, factId(stableId('d2-r2-c1-rej')), 'companion.surfaceActivity', {
      action: 'reject', at: Date.parse('2026-05-09T12:00:00.000Z'),
      digest: stableId('dig-r2-c1'), watermark: '0', surface: 'today', id: c1OldOff,
      revision: 1, planRevision: stableId('plan-r2'), directiveId: stableId('dir-r2-c1'), reopenAt: null,
    }, ['storage']);
    // S3: future forget with managed_at > NOW must not lift historical refusal prematurely.
    const s3Ref = { id: s3Target, rev: 1, accessEpoch: String(tick) };
    const s3Refusal = {
      goal: 'g', intent_key: 'practice:r2-s3',
      reopen_condition: { kind: 'learner_request' }, target_ids: [s3Target],
    };
    await seedStudioFact(tx, tick, s3RefusalId, 'companion.claim', {
      version: 1, category: 'refusal', action: 'remember', origin: 'learner', authority: 'directive',
      sticky: false, scope: { kind: 'object', object: s3Target, basis: [s3Ref] },
      evidence_refs: [], supersedes: null, text: '暂不推荐未来遗忘概念', valid_until: null, refusal: s3Refusal,
    }, ['storage']);
    await seedStudioFact(tx, tick, factId(stableId('d2-r2-s3-fgt')), 'companion.claim', {
      version: 1, category: 'refusal', action: 'forget', origin: 'learner', authority: 'directive',
      sticky: false, scope: { kind: 'object', object: s3Target, basis: [s3Ref] },
      evidence_refs: [], supersedes: { id: s3RefusalId, rev: 1, accessEpoch: String(tick) },
      managed_at: '2026-05-15T00:00:00.000Z', refusal: s3Refusal,
    }, ['storage']);
    // C2: 3-hop external chain attempt -> paper -> intakeDocument -> erased capture.source.
    await seedStudioFact(tx, tick, erasedSrc, 'capture.source', { title: '三跳来源' }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, extMat, 'capture.intakeDocument', {
      sourceId: erasedSrc,
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, extPaper, 'activity.workbookPaper', {
      title: '三跳试卷', materialId: extMat, savedAt: '2026-05-01T00:00:00.000Z', questions: [],
    }, ['storage', 'teaching']);
    await seedAttempt(tx, tick, factId(stableId('d2-r2-att3')), '2026-05-08T10:00:00.000Z', 55,
      ['storage', 'teaching'], { paperId: extPaper });
  });
  await eraseOriginal(db, { learner: studioLearner }, {
    actor: 'learner', confirmed: true, requestId: commandId(stableId('d2-r2-erase-src3')),
    root: erasedSrc, expectedRev: 1,
  }, async () => ({ ids: [erasedSrc], commandTypes: [], hasObject: false }), async () => {});

  const snap = await withSandbox(db, sb => sb.evaluate({ seed: 77 }));
  expect(snap.mpc.capacity.observed_active_days).toBe(0);
  expect(JSON.stringify(snap)).not.toContain(erasedSrc);
  for (const tid of [c1Target, s3Target]) {
    const arms = snap.mpc.bandit.arms.filter(a => a.target_id === tid && a.action_kind !== 'wait');
    expect(arms.length).toBeGreaterThanOrEqual(1);
    expect(arms.every(a => a.suppressed_by_tombstone && a.cooled)).toBe(true);
  }
  const c1Micro = snap.mpc.bandit.arms.find(a => a.target_id === c1Target && a.action_kind === 'micro_practice');
  expect(c1Micro!.posterior_lift_mean).toBeLessThan(0);
  expect(snap.horizon.nextSteps.filter(s => s.actionKind !== 'wait')).toEqual([]);

  const afterForget = await withSandbox(db, sb => sb.evaluate({ seed: 77 }), '2026-05-16T12:00:00.000Z');
  const s3Later = afterForget.mpc.bandit.arms.filter(a => a.target_id === s3Target && a.action_kind !== 'wait');
  expect(s3Later.length).toBeGreaterThanOrEqual(1);
  expect(s3Later.every(a => !a.suppressed_by_tombstone)).toBe(true);
});

studioPgTest('MAN-681 R2回归：S1未界定拒绝fail-closed与S2重放态/暂缓/擦除/目标校验', async db => {
  const { child1, child2 } = await seedDriftScenario(db, 'd2-r2-s');
  const initial = await withSandbox(db, sb => sb.evaluate({ seed: 101 }));
  const brief = initial.alignmentBrief!;
  const badRefusalId = factId(stableId('d2-r2-bad-ref'));

  // S1: damaged / unscoped active refusal fails closed across evaluate & confirmAlignment.
  await write(db, async (tx, tick) => {
    await seedStudioFact(tx, tick, badRefusalId, 'companion.claim', {
      version: 1, category: 'refusal', broken: true,
    }, ['storage']);
  });
  await withSandbox(db, async sb => {
    const blocked = await sb.evaluate({ seed: 101 });
    expect(blocked.alignmentBrief).toBeNull();
    expect(blocked.horizon.nextSteps).toEqual([]);
    expect(blocked.greenLightPrep.preparedCandidates).toEqual([]);
    expect(blocked.greenLightPrep.waitTransferInquiries).toEqual([]);
    expect(blocked.mpc.bandit.arms).toEqual([]);
    await expect(sb.confirmAlignment({
      briefId: brief.briefId, optionId: 'triage_peripheral', confirmed: true,
    }, { evalOptions: { seed: 101 } })).rejects.toMatchObject({
      status: 409, responseCode: 'unscoped_refusal_active',
    });
  });
  await eraseOriginal(db, { learner: studioLearner }, {
    actor: 'learner', confirmed: true, requestId: commandId(stableId('d2-r2-erase-badref')),
    root: badRefusalId, expectedRev: 1,
  }, async () => ({ ids: [badRefusalId], commandTypes: [], hasObject: false }), async () => {});

  // S2a: undone command replay with same requestId rejects 409 instead of reporting committed: true.
  await withSandbox(db, async sb => {
    const res = await sb.confirmAlignmentFromHttp({
      briefId: brief.briefId, optionId: 'triage_peripheral', confirmed: true, requestId: 'req-r2-undo',
    });
    expect(res).toMatchObject({ committed: true, wroteCount: 2 });
    const cmdToUndo = commandId(stableId('plan.confirmAlignmentDecision', 'req-r2-undo'));
    await undoCommand(db, {
      learner: studioLearner, commandId: cmdToUndo, requestId: 'undo-r2-s2', actor: 'learner',
    });
    await expect(sb.confirmAlignmentFromHttp({
      briefId: brief.briefId, optionId: 'triage_peripheral', confirmed: true, requestId: 'req-r2-undo',
    })).rejects.toMatchObject({ status: 409, responseCode: 'command_already_undone' });
  });

  // S2b: memoryHold / tombstone on decisionId blocks idempotent replay with 409 / 410.
  const nextNow = '2026-05-11T12:00:00.000Z';
  const nextSnap = await withSandbox(db, sb => sb.evaluate({ seed: 101 }), nextNow);
  const brief2 = nextSnap.alignmentBrief!;
  const decId2 = factId(stableId('decision', studioLearner, brief2.briefId));
  const holdDecId = factId(stableId('d2-r2-hold-dec'));
  await withSandbox(db, async sb => {
    expect(await sb.confirmAlignmentFromHttp({
      briefId: brief2.briefId, optionId: 'rebalance_weekly_cap', confirmed: true, requestId: 'req-r2-hold',
    })).toMatchObject({ committed: true, wroteCount: 2 });
    await write(db, async (tx, tick) => {
      await seedStudioFact(tx, tick, holdDecId, 'companion.memoryHold', {
        target: decId2, held: true,
      }, ['storage']);
    });
    await expect(sb.confirmAlignmentFromHttp({
      briefId: brief2.briefId, optionId: 'rebalance_weekly_cap', confirmed: true, requestId: 'req-r2-hold',
    })).rejects.toMatchObject({ status: 409, responseCode: 'memory_held' });
    await eraseOriginal(db, { learner: studioLearner }, {
      actor: 'learner', confirmed: true, requestId: commandId(stableId('d2-r2-erase-holddec')),
      root: holdDecId, expectedRev: 1,
    }, async () => ({ ids: [holdDecId], commandTypes: [], hasObject: false }), async () => {});
    await eraseOriginal(db, { learner: studioLearner }, {
      actor: 'learner', confirmed: true, requestId: commandId(stableId('d2-r2-erase-dec2')),
      root: decId2, expectedRev: 1,
    }, async () => ({ ids: [decId2], commandTypes: [], hasObject: false }), async () => {});
    await expect(sb.confirmAlignmentFromHttp({
      briefId: brief2.briefId, optionId: 'rebalance_weekly_cap', confirmed: true, requestId: 'req-r2-hold',
    })).rejects.toMatchObject({ status: 410, responseCode: 'fact_tombstoned' });
  }, nextNow);

  // S2c: direct command checks ULID tombstoneTargetId for memoryHold and tombstone.
  await write(db, async (tx, tick) => {
    await seedStudioFact(tx, tick, factId(stableId('d2-r2-hold-c1')), 'companion.memoryHold', {
      target: child1, held: true,
    }, ['storage']);
  });
  await eraseOriginal(db, { learner: studioLearner }, {
    actor: 'learner', confirmed: true, requestId: commandId(stableId('d2-r2-erase-c2')),
    root: child2, expectedRev: 1,
  }, async () => ({ ids: [child2], commandTypes: [], hasObject: false }), async () => {});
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

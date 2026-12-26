import { expect, vi } from 'vitest';
import {
  factId, recordCompletedEffect, type DbTransaction, type FactId, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { helpExposureRequest } from '@mangekyo/module-activity/views/help-exposure-values';
import { recordSurfaceActivity } from '@mangekyo/module-companion/views/surface-activity';
import { DAY_MS } from '@mangekyo/module-learner/views/mastery';
import { contributionId } from '@mangekyo/module-learner/views/misconception';
import { localDay } from '@mangekyo/module-plan/views/validation';
import {
  readVerificationContext, readyVerification, seedVerification,
} from '../../companion/test/fixtures/question-verification.ts';
import { openStudioTestConfig, writeAuthorizedRoute } from '../../companion/test/fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import {
  eraseStudioFact, expectNoLeaks, holdSeed, mapIds, mutateFactAccess, questionAssessmentContract, seedMemoryHold,
  seedStudioFacts, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { savePaper } from '../../companion/test/companion-test-helpers.ts';
import { studioTestCommands } from '../../companion/test/modules.ts';
import { researchSettingsId, stableId, studioLearner } from '../../core/identity.ts';
import * as memoryHolds from '../../core/memory-holds.ts';
import { readCurrentLearningObject } from '../../knowledge/current-learning-object.ts';
import { learnerMisconceptions, readMisconceptions } from '../../knowledge/misconceptions.ts';
import * as organizerPlanning from '../../knowledge/organizer-planning.ts';
import { openOfferingArtifacts } from '../offering-artifacts.ts';
import { openOvernightDigest } from '../overnight-digest.ts';
import {
  evaluateOpportunitySamples, openSurfaceReconciliation, recordOfferingAccounting,
  reconcileSurfaceOfferings, registerTomorrowWarmupOffering,
} from '../offering-reconciliation.ts';
import {
  createResearchPage, offeringScenario, publishSettledSlot, type SlotFactInput,
} from './fixtures/research-pg.ts';

async function overnightOfferings(db: Parameters<typeof offeringScenario>[0], key: string) {
  const { host, mods, hooks, register } = await offeringScenario(db);
  const act = studioTestCommands(db, mods, key + '-a', 'storage');
  const now = Date.now(), t0 = now - 10 * DAY_MS, tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const id = (k: string) => factId(stableId(key, k));
  const reg = (target: FactId, requestKey: string, anchor: 'focus' | 'note' | 'shelf', at = t0,
    intent?: 'review' | 'resume') => register({
    target, anchor, hours: 168, source: 'overnight', now: at, timeZone: tz, requestKey, ...(intent && { intent }),
  });
  return { host, mods, hooks, act, id, now, t0, tz, reg };
}
const publishForecast = (
  tx: DbTransaction, tick: Tick, key: string, paperId: FactId, itemId: string,
  probability: number, t0: number, reqDays = 1, inputs: readonly SlotFactInput[] = [],
) => publishSettledSlot(tx, tick, {
  idSeed: ['research-fc-id', key], slotType: 'predict.forecast', key,
  deriver: 'learner/retention-forecast@1', purpose: 'teaching', scope: { paperId }, inputs,
  value: {
    method: { id: 'cognition', version: '6.1' }, estimate: { kind: 'probabilistic', probability },
    input: {
      target: { paper: { id: paperId, rev: 2 as Revision }, itemId, condition: 'same-item', gradingVersion: 'v1' },
      window: {
        requestedAt: new Date(t0 + reqDays * DAY_MS).toISOString(),
        through: new Date(t0 + 20 * DAY_MS).toISOString(),
      },
      observedThrough: String(tick),
    },
  },
});

async function saveTaughtPaper(
  act: ReturnType<typeof studioTestCommands>, k: string, pid: FactId, savedAt: string, questions: object[],
  present?: { idFn: (key: string) => FactId; items: string[] },
) {
  await savePaper(act.send, pid, k, questions, savedAt, k);
  await act.send('activity.setWorkspaceTeaching', 't' + k, { id: pid, expectedRev: 1, enabled: true });
  if (!present) return;
  const data = { kind: 'question', paper: { id: pid, rev: 2 }, items: present.items };
  const permit = present.idFn('pm' + k);
  for (const [key, event] of [['pm' + k, { phase: 'permit' }], ['dp' + k, { phase: 'displayed', permit }]] as const) {
    await act.send('activity.recordWorkbookPresentation', key, { id: present.idFn(key), data: { ...data, ...event } });
  }
}

async function submitTaughtAttempt(
  act: ReturnType<typeof studioTestCommands>, k: string, aid: FactId, paperId: FactId,
  requestId: string, submittedAt: string, answers: Record<string, string>,
) {
  await act.send('activity.submitWorkbookAttempt', k, { id: aid, data: { paperId, requestId, submittedAt, answers } });
  await act.send('activity.setWorkspaceTeaching', 't' + k, { id: aid, expectedRev: 1, enabled: true });
}

const recordVisible = (
  act: ReturnType<typeof studioTestCommands>, idFn: (k: string) => FactId, k: string, oid: FactId, at: number,
  planRevision = idFn('pr' + k),
) => act.send(recordSurfaceActivity, k, {
  id: idFn(k), data: {
    action: 'visible', at, digest: idFn('d' + k), watermark: '0', surface: 'today',
    id: oid, revision: 1, planRevision, leaseId: idFn('l' + k), until: at + 30_000, reservation: true,
  },
});

studioPgTest('MAN-520 今天接入、锁定禁推退场、临时视图与延迟独立对账闭环', async db => {
  const { host, mods, hooks, act, id, now, t0, tz, reg } = await overnightOfferings(db, 'm520');
  const comp = studioTestCommands(db, mods, 'm520c', 'background-research');
  const today = localDay(new Date(now).toISOString(), tz)!;
  const [goal, tb, lk, lkV, wk, p1, p2, pSc, mh, mi, aH, aI, aHold, aSc] = mapIds([
    'g', 'tb', 'lk', 'lkv', 'wk', 'p1', 'p2', 'psc', 'mh', 'mi', 'ah', 'ai', 'ahold', 'asc',
  ], id);
  await seedStudioFacts(db, [
    [goal, 'activity.studyGoal', { text: '目标', status: 'active' }, ['storage']],
    [mh, 'activity.textMaterial', { title: '待暂缓', text: '文' }],
    [mi, 'activity.textMaterial', { title: '备好', text: '文' }],
  ]);
  const tbC = await createResearchPage(db, act.sendAs, 'tb', tb, '昨夜', '要点', now - 999);
  const tbO = await reg(tb, 'tb-o', 'focus', now);
  const digest = openOvernightDigest({ db, learner: studioLearner, now: () => now });
  const artifacts = openOfferingArtifacts(db);
  const dev = { online: true, supports: ['reminder', 'evidence', 'compare', 'transcript'] as const };
  expect(await digest.read()).toMatchObject({
    outcomes: [{ id: tb, offering: { id: tbO.id, anchor: 'focus' } }],
    surface: { emptyShelf: false, activeOfferingCount: 1 },
  });
  const warm = (state: 'locked' | 'suggested') => ({
    day: today, timeZone: tz, state, activityId: state, title: 'w',
    minutes: 2, open: { kind: 'activity' as const, id: mi, rev: 1 },
  });
  expect([
    await registerTomorrowWarmupOffering(db, mods, hooks, warm('locked')),
    await registerTomorrowWarmupOffering(db, mods, hooks, { day: today, timeZone: tz, state: 'empty' }),
    (await registerTomorrowWarmupOffering(db, mods, hooks, warm('suggested'), { now })).status,
  ]).toEqual([{ status: 'locked_untouched' }, { status: 'empty_shelf', reason: 'empty' }, 'registered']);
  const cfg = openStudioTestConfig('m520-');
  writeAuthorizedRoute(cfg, {}, 'm520');
  try {
    await using srv = await startStudioHttp(db, {});
    const api = studioJsonApi<Record<string, unknown>>(srv.origin, { strict: true });
    const surface = async (endpoint = '', payload?: unknown, expected = 200) => {
      const result = await api(endpoint ? 'POST' : 'GET', '/api/surface-plan' + endpoint, payload);
      expect(result.status, endpoint).toBe(expected);
      return result.body;
    };
    const lock = { kind: 'lock', date: today, activityId: 'a' };
    const setLock = (id: FactId, data: typeof lock | null) =>
      act.send('plan.saveRule', id + (data ? '-on' : '-off'), { id, expectedRev: data ? null : 1, data });
    await setLock(lk, lock);
    expect(await surface()).toMatchObject({
      base: [{ key: 'today', locked: true }, { key: 'library' }], slots: [],
    });
    await setLock(lk, null);
    const configure = (enabled: boolean, revision: number) => comp.send('companion.configureResearch',
      enabled ? 'on' : 'off', { id: researchSettingsId, revision, enabled });
    await configure(false, 0);
    expect((await surface()).claimable).toBeUndefined();
    await configure(true, 1);
    const g = await surface();
    const ctx = {
      surface: 'today', anchor: 'focus', event: 'arrival', protected: '', online: 'true',
      supports: 'reminder,evidence,compare,transcript',
    };
    const req = { ...(g.claimable as object), planRevision: g.planRevision, context: ctx };
    const { leaseId, previous } = await surface('/claim', { ...req, requestId: 'm520-claim-1' });
    const view = (expected = 200) => surface('/view', { previous }, expected);
    await surface('/visible', { ...req, leaseId, requestId: 'm520-vis-1' });
    await view();
    await surface('/events', { action: 'open', previous, requestId: 'm520-op-1' });

    for (const target of [lkV, wk]) {
      if (target === lkV) await setLock(target, lock);
      else await seedStudioFacts(db, [[wk, 'plan.rule', {
        ...lock, activityId: 'warm', warmup: { timeZone: tz, open: { kind: 'activity', id: mi, rev: 1 } },
      }, ['storage']]]);
      expect(JSON.stringify(await view(409))).not.toMatch(/昨夜|要点|artifact|entries|actions/);
      const dg = await digest.read();
      expect(dg).toMatchObject({ outcomes: [{ id: tb }], surface: { emptyShelf: true, activeOfferingCount: 0 } });
      expect(dg.outcomes[0]?.offering).toBeUndefined();
      expect(await artifacts.resolveOffering(tbO.id, { now, timeZone: tz, device: dev })).toBeUndefined();
      await setLock(target, null);
      await view();
      expect((await digest.read()).surface.activeOfferingCount).toBe(1);
    }

    // C2: selfCheck practice submission must not crash GET /api/metrics/surface-reconciliation (200) or miscount.
    await saveTaughtPaper(act, 'psc', pSc, new Date(t0 - DAY_MS).toISOString(),
      [{ id: 'q1', kind: 'exact', prompt: '2+2=?', answers: ['4'], selfCheck: true }]);
    await submitTaughtAttempt(act, 'asc', aSc, pSc, 'm520-req-sc', new Date(now + 1000).toISOString(), { q1: '4' });
    const recResp = await api('GET', '/api/metrics/surface-reconciliation');
    expect(recResp).toMatchObject({
      status: 200, body: {
        denominators: {
          confirmedVisibleExposures: 1, openedAfterVisible: 1,
          domainCompletedExposures: 0, comparableDelayedIndependentSamples: 0,
        },
        delayedIndependent: {
          verdict: 'unknown', proxyGuard: { openIsLearning: false, wroteFactCountIsLearning: false },
        },
        invariants: { allZero: true }, truncated: false,
      },
    });
    expect((await api('POST', '/api/research/overnight-digest/undo', { undo_token: tbC.commandId })).status).toBe(200);
    await view(409);
  } finally {
    cfg.close();
  }

  const savedAt = new Date(t0 - DAY_MS).toISOString();
  const baseQ = [{ id: 'q1', kind: 'exact', prompt: 'x+1=2', answers: ['1'], selfCheck: false }];
  await saveTaughtPaper(act, 'p1', p1, savedAt, baseQ);
  await saveTaughtPaper(act, 'p2', p2, savedAt, baseQ, { idFn: id, items: ['q1'] });
  const o1 = await reg(p1, 'o1', 'shelf', t0, 'review');
  const o2a = await reg(p2, 'o2a', 'focus', t0, 'review');
  const o2b = await reg(p2, 'o2b', 'note', t0, 'resume');
  const oh = await reg(mh, 'oh', 'shelf', now, 'review');
  for (const [k, oid, at, pr] of [
    ['v1', o1.id, t0, id('pr1')], ['v2', o2a.id, t0 + 5 * 3600_000, id('pr2')],
    ['v3', o2b.id, t0 + DAY_MS, id('pr3')],
  ] as const) await recordVisible(act, id, k, oid, at, pr);
  for (const [k, data] of [
    ['lt', { action: 'later', at: t0 + DAY_MS + 1000, digest: id('dl'), watermark: '0', surface: 'today',
      id: o2b.id, revision: 1, planRevision: id('pr3'), directiveId: id('dr'), reopenAt: t0 + 2 * DAY_MS }],
    ['hd', { action: 'hide', at: t0 + DAY_MS + 2000, digest: id('dh'), watermark: '0',
      surface: 'today', id: o2b.id, revision: 1, planRevision: id('pr3') }],
  ] as const) await act.send(recordSurfaceActivity, k, { id: id(k), data });
  await seedMemoryHold(db, id('hm'), mh!);
  await host.tx(tx => tx.withLearnerWrite(async tick => {
    const brEff = (stepKey: string, verdict: string, ranAtMs: number, runId: string) =>
      recordCompletedEffect(tx, tick, {
      ownerKind: 'session', ownerId: stableId('studio-endpoint-effects'), stepKey, label: 'faculty-blind-review-v1',
      input: { runId }, result: { __endpointEffect: 'v1', value: { output: { verdict }, ranAtMs, runId } },
    });
    for (const [sk, v, at, rid] of [
      ['br-pass', 'pass', t0, 'r-pass'], ['br-fail-dup', 'rework', t0, 'r-dup'],
      ['br-fail-old', 'rework', now - 45 * DAY_MS, 'r-old'], ['br-fail-solo', 'reject', t0 + 5000, 'r-solo'],
    ] as const) await brEff(sk, v, at, rid);
    await recordOfferingAccounting(tx, tick, {
      outcome: 'quality_failed', at: t0, reason: 'blind_review:rework', source: 'faculty', runId: 'r-dup',
    }, stableId('faculty-child-quality', 'r-dup'));
    await recordOfferingAccounting(tx, tick, { outcome: 'budget_blocked', at: t0, reason: 'cap', source: 'faculty' });
    await publishForecast(tx, tick, 'm520-fc', p2, 'q1', 0.4, t0, 1);
    // S2: newer forecast witnessing held fact mh must be skipped and never pollute prior/delta.
    await publishForecast(tx, tick, 'm520-fc-held', p2, 'q1', 0.99, t0, 2,
      [{ kind: 'fact', mode: 'following', id: mh, rev: 1 as Revision, accessEpoch: '0' as Tick }]);
  }));
  await host.boundHandler(mods, hooks)({
    actor: 'learner', ...helpExposureRequest(id('hl'), {
      kind: 'displayed', mount: { activityId: p1, issuance: { id: p1, rev: 1 as Revision }, item: { itemId: 'q1' } },
      alsoAppliesTo: [], content: { id: p1, rev: 1 as Revision }, step: { kind: 'hint_l1', order: 1 },
    }),
  });
  for (const [k, aid, pid, dt] of [['ah', aH, p1, 2], ['ai', aI, p2, 5], ['ahold', aHold, p2, 6]] as const) {
    await submitTaughtAttempt(act, k, aid, pid, 'm520-req-' + k, new Date(t0 + dt * DAY_MS).toISOString(), { q1: '1' });
  }
  await seedMemoryHold(db, id('h-att'), aHold!);
  const readRep = () => host.snapshot(tx => reconcileSurfaceOfferings(tx, {
    now: now + 5 * 3600_000, timeZone: tz, lookbackDays: 30,
    opportunitySamples: [
      { goal: goal, intentKey: o2a.intentKey, suitable: true },
      { goal: goal, intentKey: o1.intentKey, suitable: false },
    ],
  }));
  const rep = await readRep();
  expect(rep).toMatchObject({
    denominators: { confirmedVisibleExposures: 3, comparableDelayedIndependentSamples: 1, assistedExcludedSamples: 1 },
    delayedIndependent: {
      verdict: 'unknown', comparableSampleCount: 1, assistedExcludedCount: 1, observedMeanDelta: 0.6,
      duplicateOutcomeCount: 0,
    },
    opportunityEval: { status: 'measured', precision: 0.5, recall: 1 },
    invariants: {
      unauthorizedPresentations: 0, repushedAfterRejection: 0, focusHijacks: 0,
      crossDeviceDuplicateActiveExposures: 0, duplicateLearningOutcomeCredits: 0, allZero: true,
    },
    truncated: false,
  });
  expect([rep.accounting.qualityFailed.count, rep.rates.wrongTimingRate, rep.rates.restoreRate,
    evaluateOpportunitySamples([], new Set()).status]).toEqual([2, 0.3333, 0.3333, 'unknown']);
  for (const key of ['missingBasis', 'budgetBlocked', 'preparedNotShown', 'shownUnused'] as const) {
    expect(rep.accounting[key].count, key).toBeGreaterThanOrEqual(1);
  }
  expectNoLeaks(rep, [tb, tbO.id, tbO.intentKey, mh, oh.id, oh.intentKey, aHold, aSc]);

  // S2 + C4: memoryHold on offering, revocation on target, and eraseOriginal leak zero IDs and keep allZero true.
  await seedMemoryHold(db, id('h-off'), o1.id);
  const repHeldOff = await readRep();
  expect(repHeldOff).toMatchObject({
    denominators: { confirmedVisibleExposures: 2, assistedExcludedSamples: 0, comparableDelayedIndependentSamples: 1 },
    delayedIndependent: { observedMeanDelta: 0.6 }, invariants: { unauthorizedPresentations: 0, allZero: true },
  });
  expectNoLeaks(repHeldOff, [o1.id, o1.intentKey, aH, mh, oh.id, aHold]);

  await mutateFactAccess(db, p2, { purpose: ['storage'] });
  const repRevoked = await readRep();
  expect(repRevoked).toMatchObject({
    denominators: { confirmedVisibleExposures: 0, comparableDelayedIndependentSamples: 0 },
    delayedIndependent: { observedMeanDelta: null }, invariants: { unauthorizedPresentations: 0, allZero: true },
  });
  expectNoLeaks(repRevoked, [p2, o2a.id, o2a.intentKey, o2b.id, o2b.intentKey, aI]);

  await eraseStudioFact(db, o2a.id, stableId('m520-er-off'));
  const repErased = await openSurfaceReconciliation(db).read();
  expect(repErased.invariants).toMatchObject({
    unauthorizedPresentations: 0, duplicateLearningOutcomeCredits: 0, allZero: true,
  });
  expectNoLeaks(repErased, [o2a.id, o2a.intentKey, o1.id, p2, mh, oh.id, aHold, aI]);

  await seedMemoryHold(db, id('h-goal'), goal!);
  expectNoLeaks(await readRep(), [goal]);
});

studioPgTest('MAN-520 多题试卷按题项精确匹配防跨题污染，且单快照 listMemoryHolds 与 planningFlow 最多一次', async db => {
  const { host, mods, act, id: mq, now, t0, tz, reg } = await overnightOfferings(db, 'm520mq');
  const teach = studioTestCommands(db, mods, 'm520mq-t', 'teaching');
  const [goal, c1, tb, we, mat, s1, s2, s3, pMulti, pSc, aMulti, aSc, corr, turn] = mapIds([
    'g', 'c1', 'tb', 'we', 'mat', 's1', 's2', 's3', 'pm', 'psc', 'am', 'asc', 'corr', 'turn',
  ], mq);
  await seedStudioFacts(db, [
    [goal, 'activity.studyGoal', { text: '目标', status: 'active' }, ['storage']],
    [c1, 'content.asset', { kind: 'concept', title: '概念1', blocks: [], basis: [] }, ['storage', 'teaching']],
    [we, 'activity.workspaceEntry', { kind: 'page', title: '页1', body: '工作区笔记正文', tags: [], links: [], basis: [] },
      ['storage', 'teaching']],
    [mat, 'activity.textMaterial', { title: '材料1', text: '阅读材料正文', savedAt: new Date(t0 - DAY_MS).toISOString() },
      ['storage', 'teaching']],
    holdSeed(mq('hold-extra'), mq('unrelated')),
  ]);
  await createResearchPage(db, act.sendAs, 'tb', tb, '教材1', '教材正文');
  for (const [qid, key, prompt] of [[s1, 'q1', 'S1?'], [s2, 'q2', 'S2?'], [s3, 'q3', 'S3?']] as const) {
    await teach.send('content.saveQuestion', key, {
      id: qid, purpose: 'teaching', asset: { ...simpleQuestionAsset(key, prompt), ...questionAssessmentContract('1') },
    });
    const vc = await readVerificationContext(db, studioLearner, qid);
    const qRef = { id: qid, rev: 1 as Revision, accessEpoch: '0', recheck: vc.recheck };
    await seedVerification(
      db, studioLearner, qRef, vc.tick, 'content/question-verification', readyVerification(qRef, '1'), true,
    );
  }
  const shelf = (target: FactId, key: string, intent: 'review' | 'resume' = 'review') =>
    reg(target, key, 'shelf', t0, intent);
  const o2 = await shelf(s2, 'o2');
  const o3 = await shelf(s3, 'o3');
  const other = [await shelf(tb, 'otb', 'resume'), await shelf(we, 'owe'), await shelf(mat, 'omat')];
  await recordVisible(act, mq, 'v2', o2.id, t0);
  await recordVisible(act, mq, 'v3', o3.id, t0 + 5 * 3600_000);
  const savedAt = new Date(t0 - DAY_MS).toISOString();
  const exact = (item: string, prompt: string, source: FactId, selfCheck = false) => ({
    id: item, kind: 'exact', prompt, answers: ['1'], selfCheck, sourceQuestionRef: { id: source, rev: 1 },
  });
  const q1 = exact('q1', 'S1?', s1);
  const present = { idFn: mq, items: ['q1', 'q2'] };
  const q2 = { ...exact('q2', 'S2?', s2), conceptIds: [c1] };
  await saveTaughtPaper(act, 'pm', pMulti, savedAt, [q1, q2], present);
  await saveTaughtPaper(act, 'psc', pSc, savedAt, [q1, exact('q2', 'S3?', s3, true)], present);
  await host.tx(tx => tx.withLearnerWrite(async tick => {
    for (const [k, pid, itemId] of [['fc1', pMulti, 'q1'], ['fc2', pMulti, 'q2'], ['fc3', pSc, 'q1']] as const) {
      await publishForecast(tx, tick, 'm520mq-' + k, pid, itemId, 0.4, t0);
    }
  }));
  await submitTaughtAttempt(act, 'am', aMulti, pMulti, 'm520mq-am', new Date(t0 + 5 * DAY_MS).toISOString(),
    { q1: '1', q2: '999' });
  await submitTaughtAttempt(act, 'asc', aSc, pSc, 'm520mq-asc', new Date(t0 + 6 * DAY_MS).toISOString(),
    { q1: '1', q2: '1' });
  const curObj = await host.snapshot(tx =>
    readCurrentLearningObject(tx, { kind: 'attempt', id: aMulti, rev: 2, itemId: 'q2' }, () => true));
  expect(curObj?.basisDigest).toBeTruthy();
  const misContribs = [
    { origin: 'activity.workbookAttempt', source: { id: aMulti, rev: 2 as Revision, accessEpoch: '1' as never },
      itemId: 'q2', conceptId: c1 },
    { origin: 'activity.workbookCorrection', source: { id: corr, rev: 1 as Revision, accessEpoch: '0' as never },
      itemId: 'q2', conceptId: c1 },
    { origin: 'activity.studyTurn', source: { id: turn, rev: 1 as Revision, accessEpoch: '0' as never },
      itemId: 'q2', conceptId: c1, turnUses: ['teaching'] },
  ];
  await seedStudioFacts(db, [
    [corr, 'activity.workbookCorrection', {
      paperId: pMulti, attempt: { id: aMulti, rev: 2 }, itemId: 'q2', accessEpoch: '1',
      correctedAt: new Date(t0 + 6 * DAY_MS).toISOString(), correctedAnswer: '1', verdict: 'incorrect',
    }, ['storage', 'teaching']],
    [turn, 'activity.studyTurn', {
      sessionId: mq('sess'), caseId: 'companion', answer: '原来符号看反了',
      currentObject: { kind: 'attempt', id: aMulti, rev: 2, itemId: 'q2', basisDigest: curObj!.basisDigest },
    }, ['storage', 'teaching']],
    ...misContribs.map(c => [contributionId(c), 'learner.misconception', c, ['storage', 'teaching']] as const),
  ]);
  using holdSpy = vi.spyOn(memoryHolds, 'listMemoryHolds');
  using flowSpy = vi.spyOn(organizerPlanning, 'planningFlow');
  const reconcile = async () => {
    holdSpy.mockClear();
    flowSpy.mockClear();
    const report = await host.snapshot(tx => reconcileSurfaceOfferings(tx, { now, timeZone: tz, lookbackDays: 30 }));
    expect(holdSpy).toHaveBeenCalledTimes(1);
    expect(flowSpy.mock.calls.length).toBeLessThanOrEqual(1);
    expect(report.invariants.allZero).toBe(true);
    return report;
  };
  const rep = await reconcile();
  expect(rep.items.map(item => item.offeringId)).toEqual(expect.arrayContaining(other.map(o => o.id)));
  holdSpy.mockClear();
  const misRead = await host.snapshot(tx => readMisconceptions(tx, learnerMisconceptions(tx, new Set())));
  expect(holdSpy).toHaveBeenCalledTimes(0);
  expect(new Set(misRead.items.flatMap(m => m.value.evidenceRefs.map(e => e.origin))))
    .toEqual(new Set(['activity.workbookAttempt', 'activity.workbookCorrection', 'activity.studyTurn']));
  expect(rep.items.find(i => i.offeringId === o2.id)).toMatchObject({
    domainCompleted: true, completionCredentials: [{ id: aMulti, independence: 'independent' }],
    delayedIndependent: {
      status: 'measured', comparableSamples: [{ submissionId: aMulti, score: 0, priorOrBaseline: 0.4, delta: -0.4 }],
    },
  });
  expect(rep.items.find(i => i.offeringId === o3.id)).toMatchObject({
    domainCompleted: false, completionCredentials: [],
    delayedIndependent: { comparableSamples: [], assistedExcludedCount: 0 },
  });
  await seedMemoryHold(db, mq('hold-goal'), goal);
  await reconcile();
});

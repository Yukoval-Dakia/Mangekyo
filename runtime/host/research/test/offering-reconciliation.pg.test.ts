import { expect, vi } from 'vitest';
import {
  commandId, derivationId, eraseOriginal, factId, recordCompletedEffect, storeSettledValue,
  type FactId, type Revision,
} from '@mangekyo/kernel/host-api';
import { helpExposureRequest } from '@mangekyo/module-activity/views/help-exposure-values';
import { recordSurfaceActivity } from '@mangekyo/module-companion/views/surface-activity';
import { DAY_MS } from '@mangekyo/module-learner/views/mastery';
import { contributionId } from '@mangekyo/module-learner/views/misconception';
import { localDay } from '@mangekyo/module-plan/views/validation';
import {
  readVerificationContext, readyVerification, seedVerification,
} from '../../companion/test/fixtures/question-verification.ts';
import { mockProviderSettings, openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import {
  mutateFactAccess, questionAssessmentContract, seedStudioFact, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { researchSettingsId, stableId, studioHost, studioLearner } from '../../core/identity.ts';
import * as memoryHolds from '../../core/memory-holds.ts';
import { readCurrentLearningObject } from '../../knowledge/current-learning-object.ts';
import { learnerMisconceptions, readMisconceptions } from '../../knowledge/misconceptions.ts';
import * as organizerPlanning from '../../knowledge/organizer-planning.ts';
import { openOfferingArtifacts } from '../offering-artifacts.ts';
import { openOvernightDigest } from '../overnight-digest.ts';
import {
  evaluateOpportunitySamples, openSurfaceReconciliation, recordOfferingAccounting,
  reconcileSurfaceOfferings, registerPreparedOffering, registerTomorrowWarmupOffering,
} from '../offering-reconciliation.ts';

const id = (k: string) => factId(stableId('m520', k));

studioPgTest('MAN-520 今天接入、锁定禁推退场、临时视图与延迟独立对账闭环', async db => {
  const [host, hooks, now] = [studioHost(db), createStudioCommandHooks(), Date.now()];
  const mods = await loadStudioTestModules('activity', 'companion', 'content', 'plan');
  const [act, comp] = [studioTestCommands(db, mods, 'm520a', 'storage'),
    studioTestCommands(db, mods, 'm520c', 'background-research')];
  const [tz, t0] = [Intl.DateTimeFormat().resolvedOptions().timeZone, now - 10 * DAY_MS];
  const today = localDay(new Date(now).toISOString(), tz)!;
  const [goal, tb, lk, lkV, wk, p1, p2, pSc, mh, mi, aH, aI, aHold, aSc] = [
    'g', 'tb', 'lk', 'lkv', 'wk', 'p1', 'p2', 'psc', 'mh', 'mi', 'ah', 'ai', 'ahold', 'asc',
  ].map(id) as FactId[];
  await host.tx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, goal!, 'activity.studyGoal', { text: '目标', status: 'active' }, ['storage']);
    await seedStudioFact(tx, tick, mh!, 'activity.textMaterial', { title: '待暂缓', text: '文' });
    await seedStudioFact(tx, tick, mi!, 'activity.textMaterial', { title: '备好', text: '文' });
  }));
  const tbC = await act.sendAs('content.createTextbookPage', 'tb', {
    id: tb, clientEditSeq: 0, purpose: ['storage', 'teaching'],
    page: {
      title: '昨夜',
      blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '要点' } }],
    },
  }, 'companion');
  await host.tx(tx => tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
    ownerKind: 'session', ownerId: tbC.commandId, stepKey: 'bg-tb',
    label: 'background-textbook-created-v1', input: {}, result: { at: now - 999 },
  })));
  const reg = (target: FactId, anchor: 'focus' | 'note' | 'shelf', k: string, at = now, intent?: 'review' | 'resume') =>
    host.lockedTx(tx => registerPreparedOffering(db, tx, mods, hooks,
      { target, anchor, hours: 168, source: 'overnight', now: at, requestKey: k, ...(intent ? { intent } : {}) }));
  const tbO = (await reg(tb!, 'focus', 'tb-o')) as { id: FactId; intentKey: string };
  const digest = openOvernightDigest({ db, learner: studioLearner, now: () => now });
  const artifacts = openOfferingArtifacts(db);
  const dev = { online: true, supports: ['reminder', 'evidence', 'compare', 'transcript'] as const };
  expect(await digest.read()).toMatchObject({
    outcomes: [{ id: tb, offering: { id: tbO.id, anchor: 'focus' } }],
    surface: { emptyShelf: false, activeOfferingCount: 1 },
  });
  const warm = (state: 'locked' | 'suggested') => ({ day: today, timeZone: tz, state, activityId: state, title: 'w',
    minutes: 2, open: { kind: 'activity' as const, id: mi!, rev: 1 } });
  expect([
    await registerTomorrowWarmupOffering(db, mods, hooks, warm('locked')),
    await registerTomorrowWarmupOffering(db, mods, hooks, { day: today, timeZone: tz, state: 'empty' }),
    (await registerTomorrowWarmupOffering(db, mods, hooks, warm('suggested'), { now })).status,
  ]).toEqual([{ status: 'locked_untouched' }, { status: 'empty_shelf', reason: 'empty' }, 'registered']);
  const [cfg, settings] = [openStudioTestConfig('m520-'), mockProviderSettings()];
  cfg.writeSettings(settings);
  cfg.writeAccess({ version: 1, routes: { default: { enabled: true, baseUrl: settings.baseUrl,
    protocol: settings.protocol, revision: 'm520', credentialRevision: 'rev-1' } } });
  const srv = await startStudioHttp(db, {});
  try {
    const api = studioJsonApi<Record<string, unknown>>(srv.origin);
    await act.send('plan.saveRule', 'lk1',
      { id: lk, expectedRev: null, data: { kind: 'lock', date: today, activityId: 'a' } });
    expect((await api('GET', '/api/surface-plan')).body).toMatchObject({
      base: [{ key: 'today', locked: true }, { key: 'library' }], slots: [],
    });
    await act.send('plan.saveRule', 'lk2', { id: lk, expectedRev: 1, data: null });
    await comp.send('companion.configureResearch', 'off', { id: researchSettingsId, revision: 0, enabled: false });
    expect((await api('GET', '/api/surface-plan')).body.claimable).toBeUndefined();
    await comp.send('companion.configureResearch', 'on', { id: researchSettingsId, revision: 1, enabled: true });
    const g = (await api('GET', '/api/surface-plan')).body;
    const ctx = { surface: 'today', anchor: 'focus', event: 'arrival', protected: '', online: 'true',
      supports: 'reminder,evidence,compare,transcript' };
    const req = { ...(g.claimable as object), planRevision: g.planRevision, context: ctx };
    const cl = (await api('POST', '/api/surface-plan/claim', { ...req, requestId: 'm520-claim-1' })).body;
    expect([
      (await api('POST', '/api/surface-plan/visible', { ...req, leaseId: cl.leaseId, requestId: 'm520-vis-1' })).status,
      (await api('POST', '/api/surface-plan/view', { previous: cl.previous })).status,
      (await api('POST', '/api/surface-plan/events',
        { action: 'open', previous: cl.previous, requestId: 'm520-op-1' })).status,
    ]).toEqual([200, 200, 200]);

    // S1: active focus lease must return 409 zero-leak under ordinary today lock & due warmup lock, then recover.
    const assertLockedBlocked = async () => {
      const lockedView = await api('POST', '/api/surface-plan/view', { previous: cl.previous });
      expect(lockedView.status).toBe(409);
      expect(JSON.stringify(lockedView.body)).not.toMatch(/昨夜|要点|artifact|entries|actions/);
      expect(await digest.read()).toMatchObject({
        outcomes: [{ id: tb }], surface: { emptyShelf: true, activeOfferingCount: 0 },
      });
      expect((await digest.read()).outcomes[0]?.offering).toBeUndefined();
      expect(await artifacts.resolveOffering(tbO.id, { now, timeZone: tz, device: dev })).toBeUndefined();
    };
    await act.send('plan.saveRule', 'lkv1',
      { id: lkV, expectedRev: null, data: { kind: 'lock', date: today, activityId: 'a' } });
    await assertLockedBlocked();
    await act.send('plan.saveRule', 'lkv2', { id: lkV, expectedRev: 1, data: null });
    expect((await api('POST', '/api/surface-plan/view', { previous: cl.previous })).status).toBe(200);
    await host.tx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, wk!, 'plan.rule', {
      kind: 'lock', date: today, activityId: 'warm',
      warmup: { timeZone: tz, open: { kind: 'activity', id: mi!, rev: 1 } },
    }, ['storage'])));
    await assertLockedBlocked();
    await act.send('plan.saveRule', 'wk-off', { id: wk, expectedRev: 1, data: null });
    expect((await api('POST', '/api/surface-plan/view', { previous: cl.previous })).status).toBe(200);
    expect((await digest.read()).surface.activeOfferingCount).toBe(1);

    // C2: selfCheck practice submission must not crash GET /api/metrics/surface-reconciliation (200) or miscount.
    await act.send('activity.saveWorkbookPaper', 'psc', { id: pSc, data: { title: '自检卷', materialId: null,
      savedAt: new Date(t0 - DAY_MS).toISOString(),
      questions: [{ id: 'q1', kind: 'exact', prompt: '2+2=?', answers: ['4'], selfCheck: true }] } });
    await act.send('activity.setWorkspaceTeaching', 'tpsc', { id: pSc, expectedRev: 1, enabled: true });
    await act.send('activity.submitWorkbookAttempt', 'asc', { id: aSc, data: { paperId: pSc, requestId: 'm520-req-sc',
      submittedAt: new Date(now + 1000).toISOString(), answers: { q1: '4' } } });
    await act.send('activity.setWorkspaceTeaching', 'tasc', { id: aSc, expectedRev: 1, enabled: true });

    const recResp = await api('GET', '/api/metrics/surface-reconciliation');
    expect(recResp.status).toBe(200);
    expect(recResp.body).toMatchObject({
      denominators: {
        confirmedVisibleExposures: 1, openedAfterVisible: 1,
        domainCompletedExposures: 0, comparableDelayedIndependentSamples: 0,
      },
      delayedIndependent: {
        verdict: 'unknown', proxyGuard: { openIsLearning: false, wroteFactCountIsLearning: false },
      },
      invariants: { allZero: true },
      truncated: false,
    });
    expect((await api('POST', '/api/research/overnight-digest/undo', { undo_token: tbC.commandId })).status).toBe(200);
    expect((await api('POST', '/api/surface-plan/view', { previous: cl.previous })).status).toBe(409);
  } finally {
    await srv.close();
    cfg.close();
  }
  for (const [k, pid] of [['p1', p1!], ['p2', p2!]] as const) {
    await act.send('activity.saveWorkbookPaper', k, { id: pid, data: { title: k, materialId: null,
      savedAt: new Date(t0 - DAY_MS).toISOString(),
      questions: [{ id: 'q1', kind: 'exact', prompt: 'x+1=2', answers: ['1'], selfCheck: false }] } });
    await act.send('activity.setWorkspaceTeaching', 't' + k, { id: pid, expectedRev: 1, enabled: true });
  }
  const [o1, o2a, o2b] = [await reg(p1!, 'shelf', 'o1', t0, 'review'), await reg(p2!, 'focus', 'o2a', t0, 'review'),
    await reg(p2!, 'note', 'o2b', t0, 'resume')] as { id: FactId; intentKey: string }[];
  const oh = (await reg(mh!, 'shelf', 'oh', now, 'review')) as { id: FactId; intentKey: string };
  const rec = (k: string, data: Record<string, unknown>) => act.send(recordSurfaceActivity, k, { id: id(k), data });
  for (const [k, oid, at, pr] of [['v1', o1!.id, t0, id('pr1')], ['v2', o2a!.id, t0 + 5 * 3600_000, id('pr2')],
    ['v3', o2b!.id, t0 + DAY_MS, id('pr3')]] as const) {
    await rec(k, { action: 'visible', at, digest: id('d' + k), watermark: '0', surface: 'today',
      id: oid, revision: 1, planRevision: pr, leaseId: id('l' + k), until: at + 30_000, reservation: true });
  }
  await rec('lt', { action: 'later', at: t0 + DAY_MS + 1000, digest: id('dl'), watermark: '0', surface: 'today',
    id: o2b!.id, revision: 1, planRevision: id('pr3'), directiveId: id('dr'), reopenAt: t0 + 2 * DAY_MS });
  await rec('hd', { action: 'hide', at: t0 + DAY_MS + 2000, digest: id('dh'), watermark: '0',
    surface: 'today', id: o2b!.id, revision: 1, planRevision: id('pr3') });
  await host.tx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, id('hm'), 'companion.memoryHold', { target: mh!, held: true }, ['storage']);
    // C1: blind review pass ignored, duplicate fail with accounting counted once, stale fail out of lookback ignored.
    const brEff = (stepKey: string, verdict: string, ranAtMs: number, runId: string) => recordCompletedEffect(
      tx, tick, {
        ownerKind: 'session', ownerId: stableId('studio-endpoint-effects'), stepKey,
        label: 'faculty-blind-review-v1', input: { runId },
        result: { __endpointEffect: 'v1', value: { output: { verdict }, ranAtMs, runId } },
      },
    );
    await brEff('br-pass', 'pass', t0, 'r-pass');
    await brEff('br-fail-dup', 'rework', t0, 'r-dup');
    await brEff('br-fail-old', 'rework', now - 45 * DAY_MS, 'r-old');
    await brEff('br-fail-solo', 'reject', t0 + 5000, 'r-solo');
    await recordOfferingAccounting(tx, tick, {
      outcome: 'quality_failed', at: t0, reason: 'blind_review:rework', source: 'faculty', runId: 'r-dup',
    }, stableId('faculty-child-quality', 'r-dup'));
    await recordOfferingAccounting(tx, tick, { outcome: 'budget_blocked', at: t0, reason: 'cap', source: 'faculty' });
    await storeSettledValue(tx, tick, { kind: 'publish', id: derivationId(stableId('m520-fc')), previous: null,
      key: 'm520-fc', slotType: 'predict.forecast', deriver: 'learner/retention-forecast@1', scope: { paperId: p2! },
      value: { kind: 'value', value: { method: { id: 'cognition', version: '6.1' },
        estimate: { kind: 'probabilistic', probability: 0.4 },
        input: {
          target: {
            paper: { id: p2!, rev: 2 as Revision }, itemId: 'q1', condition: 'same-item', gradingVersion: 'v1',
          },
          window: {
            requestedAt: new Date(t0 + DAY_MS).toISOString(), through: new Date(t0 + 20 * DAY_MS).toISOString(),
          },
          observedThrough: String(tick) } } },
      manifest: { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs: [] },
    }, { async onSlotChanged() {} });
    // S2: newer forecast witnessing held fact mh must be skipped and never pollute prior/delta.
    await storeSettledValue(tx, tick, { kind: 'publish', id: derivationId(stableId('m520-fc-held')), previous: null,
      key: 'm520-fc-held', slotType: 'predict.forecast', deriver: 'learner/retention-forecast@1',
      scope: { paperId: p2! },
      value: { kind: 'value', value: { method: { id: 'cognition', version: '6.1' },
        estimate: { kind: 'probabilistic', probability: 0.99 },
        input: {
          target: {
            paper: { id: p2!, rev: 2 as Revision }, itemId: 'q1', condition: 'same-item', gradingVersion: 'v1',
          },
          window: {
            requestedAt: new Date(t0 + 2 * DAY_MS).toISOString(), through: new Date(t0 + 20 * DAY_MS).toISOString(),
          },
          observedThrough: String(tick) } } },
      manifest: {
        version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
        inputs: [{ kind: 'fact', mode: 'following', id: mh!, rev: 1 as Revision, accessEpoch: '0' as never }],
      },
    }, { async onSlotChanged() {} });
  }));
  await host.boundHandler(mods, hooks)({ actor: 'learner', ...helpExposureRequest(id('hl'), { kind: 'displayed',
    mount: { activityId: p1!, issuance: { id: p1!, rev: 1 as Revision }, item: { itemId: 'q1' } },
    alsoAppliesTo: [], content: { id: p1!, rev: 1 as Revision }, step: { kind: 'hint_l1', order: 1 } }) });
  await act.send('activity.recordWorkbookPresentation', 'pm', {
    id: id('pm'), data: { kind: 'question', phase: 'permit', paper: { id: p2!, rev: 2 }, items: ['q1'] },
  });
  await act.send('activity.recordWorkbookPresentation', 'dp', {
    id: id('dp'),
    data: { kind: 'question', phase: 'displayed', paper: { id: p2!, rev: 2 }, items: ['q1'], permit: id('pm') },
  });
  for (const [k, aid, pid, dt] of [['ah', aH!, p1!, 2], ['ai', aI!, p2!, 5], ['ahold', aHold!, p2!, 6]] as const) {
    await act.send('activity.submitWorkbookAttempt', k, { id: aid, data: { paperId: pid, requestId: 'm520-req-' + k,
      submittedAt: new Date(t0 + dt * DAY_MS).toISOString(), answers: { q1: '1' } } });
    await act.send('activity.setWorkspaceTeaching', 't' + k, { id: aid, expectedRev: 1, enabled: true });
  }
  await host.tx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, id('h-att'), 'companion.memoryHold', { target: aHold!, held: true }, ['storage'])));
  const readRep = () => host.snapshot(tx => reconcileSurfaceOfferings(tx, {
    now: now + 5 * 3600_000, timeZone: tz, lookbackDays: 30,
    opportunitySamples: [{ goal: goal!, intentKey: o2a!.intentKey, suitable: true },
      { goal: goal!, intentKey: o1!.intentKey, suitable: false }],
  }));
  const rep = await readRep();
  expect(rep).toMatchObject({
    denominators: { confirmedVisibleExposures: 3, comparableDelayedIndependentSamples: 1, assistedExcludedSamples: 1 },
    delayedIndependent: { verdict: 'unknown', comparableSampleCount: 1, assistedExcludedCount: 1,
      observedMeanDelta: 0.6, duplicateOutcomeCount: 0 },
    opportunityEval: { status: 'measured', precision: 0.5, recall: 1 },
    invariants: { unauthorizedPresentations: 0, repushedAfterRejection: 0, focusHijacks: 0,
      crossDeviceDuplicateActiveExposures: 0, duplicateLearningOutcomeCredits: 0, allZero: true },
    truncated: false,
  });
  expect(rep.accounting.qualityFailed.count).toBe(2);
  expect([rep.rates.wrongTimingRate, rep.rates.restoreRate, evaluateOpportunitySamples([], new Set()).status])
    .toEqual([0.3333, 0.3333, 'unknown']);
  expect([rep.accounting.missingBasis.count, rep.accounting.budgetBlocked.count, rep.accounting.qualityFailed.count,
    rep.accounting.preparedNotShown.count, rep.accounting.shownUnused.count].every(n => n >= 1)).toBe(true);
  const raw1 = JSON.stringify(rep);
  for (const secret of [tb!, tbO.id, tbO.intentKey, mh!, oh.id, oh.intentKey, aHold!, aSc!]) {
    expect(raw1).not.toContain(secret);
  }

  // S2 + C4: memoryHold on offering, revocation on target, and eraseOriginal leak zero IDs and keep allZero true.
  await host.tx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, id('h-off'), 'companion.memoryHold', { target: o1!.id, held: true }, ['storage'])));
  const repHeldOff = await readRep();
  expect(repHeldOff).toMatchObject({
    denominators: { confirmedVisibleExposures: 2, assistedExcludedSamples: 0, comparableDelayedIndependentSamples: 1 },
    delayedIndependent: { observedMeanDelta: 0.6 },
    invariants: { unauthorizedPresentations: 0, allZero: true },
  });
  for (const secret of [o1!.id, o1!.intentKey, aH!, mh!, oh.id, aHold!]) {
    expect(JSON.stringify(repHeldOff)).not.toContain(secret);
  }

  await mutateFactAccess(db, p2!, { purpose: ['storage'] });
  const repRevoked = await readRep();
  expect(repRevoked).toMatchObject({
    denominators: { confirmedVisibleExposures: 0, comparableDelayedIndependentSamples: 0 },
    delayedIndependent: { observedMeanDelta: null },
    invariants: { unauthorizedPresentations: 0, allZero: true },
  });
  for (const secret of [p2!, o2a!.id, o2a!.intentKey, o2b!.id, o2b!.intentKey, aI!]) {
    expect(JSON.stringify(repRevoked)).not.toContain(secret);
  }

  await eraseOriginal(db, { learner: studioLearner }, { actor: 'learner', confirmed: true,
    requestId: commandId(stableId('m520-er-off')), root: o2a!.id, expectedRev: 1 },
  async () => ({ ids: [o2a!.id], commandTypes: [], hasObject: false }), async () => {});
  const repErased = await openSurfaceReconciliation(db).read();
  expect(repErased.invariants).toMatchObject({
    unauthorizedPresentations: 0, duplicateLearningOutcomeCredits: 0, allZero: true,
  });
  for (const secret of [o2a!.id, o2a!.intentKey, o1!.id, p2!, mh!, oh.id, aHold!, aI!]) {
    expect(JSON.stringify(repErased)).not.toContain(secret);
  }

  await host.tx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, id('h-goal'), 'companion.memoryHold', { target: goal!, held: true }, ['storage'])));
  expect(JSON.stringify(await readRep())).not.toContain(goal!);
});

studioPgTest('MAN-520 多题试卷按题项精确匹配防跨题污染，且单快照 listMemoryHolds 与 planningFlow 最多一次', async db => {
  const [host, hooks, now] = [studioHost(db), createStudioCommandHooks(), Date.now()];
  const mods = await loadStudioTestModules('activity', 'companion', 'content', 'plan');
  const [act, teach] = [studioTestCommands(db, mods, 'm520mq-a', 'storage'),
    studioTestCommands(db, mods, 'm520mq-t', 'teaching')];
  const [tz, t0] = [Intl.DateTimeFormat().resolvedOptions().timeZone, now - 10 * DAY_MS];
  const mq = (k: string) => factId(stableId('m520mq', k));
  const [goal, c1, tb, we, mat, s1, s2, s3, pMulti, pSc, aMulti, aSc, corr, turn] = [
    'g', 'c1', 'tb', 'we', 'mat', 's1', 's2', 's3', 'pm', 'psc', 'am', 'asc', 'corr', 'turn',
  ].map(mq) as FactId[];
  await host.tx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, goal!, 'activity.studyGoal', { text: '目标', status: 'active' }, ['storage']);
    await seedStudioFact(tx, tick, c1!, 'content.asset',
      { kind: 'concept', title: '概念1', blocks: [], basis: [] }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, we!, 'activity.workspaceEntry',
      { kind: 'page', title: '页1', body: '工作区笔记正文', tags: [], links: [], basis: [] }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, mat!, 'activity.textMaterial',
      { title: '材料1', text: '阅读材料正文', savedAt: new Date(t0 - DAY_MS).toISOString() }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, mq('hold-extra'), 'companion.memoryHold',
      { target: mq('unrelated'), held: true }, ['storage']);
  }));
  await act.sendAs('content.createTextbookPage', 'tb', {
    id: tb, clientEditSeq: 0, purpose: ['storage', 'teaching'],
    page: { title: '教材1', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '教材正文' } }] },
  }, 'companion');
  for (const [qid, key, prompt] of [[s1!, 'q1', 'S1?'], [s2!, 'q2', 'S2?'], [s3!, 'q3', 'S3?']] as const) {
    await teach.send('content.saveQuestion', key, {
      id: qid, purpose: 'teaching', asset: { ...simpleQuestionAsset(key, prompt), ...questionAssessmentContract('1') },
    });
    const vc = await readVerificationContext(db, studioLearner, qid);
    const qRef = { id: qid, rev: 1 as Revision, accessEpoch: '0', recheck: vc.recheck };
    await seedVerification(
      db, studioLearner, qRef, vc.tick, 'content/question-verification', readyVerification(qRef, '1'), true,
    );
  }
  const reg = (target: FactId, k: string, intent: 'review' | 'resume' = 'review') =>
    host.lockedTx(tx => registerPreparedOffering(db, tx, mods, hooks, {
      target, anchor: 'shelf', hours: 168, source: 'overnight', now: t0, timeZone: tz, requestKey: k, intent,
    }));
  const [o2, o3, oTb, oWe, oMat] = [
    await reg(s2!, 'o2'), await reg(s3!, 'o3'),
    await reg(tb!, 'otb', 'resume'), await reg(we!, 'owe'), await reg(mat!, 'omat'),
  ];
  expect([o2, o3, oTb, oWe, oMat].map(o => o.status)).toEqual(Array(5).fill('registered'));
  if (o2.status !== 'registered' || o3.status !== 'registered'
      || oTb.status !== 'registered' || oWe.status !== 'registered' || oMat.status !== 'registered') {
    throw new Error('expected registered');
  }
  for (const [k, oid, at] of [['v2', o2!.id, t0], ['v3', o3!.id, t0 + 5 * 3600_000]] as const) {
    await act.send(recordSurfaceActivity, k, {
      id: mq(k), data: {
        action: 'visible', at, digest: mq('d' + k), watermark: '0', surface: 'today',
        id: oid, revision: 1, planRevision: mq('pr' + k), leaseId: mq('l' + k), until: at + 30_000, reservation: true,
      },
    });
  }
  const savePaper = async (
    pid: FactId, k: string, q2Source: FactId, q2Prompt: string, q2SelfCheck: boolean, q2Concepts?: FactId[],
  ) => {
    await act.send('activity.saveWorkbookPaper', k, {
      id: pid, data: {
        title: k, materialId: null, savedAt: new Date(t0 - DAY_MS).toISOString(),
        questions: [
          { id: 'q1', kind: 'exact', prompt: 'S1?', answers: ['1'], selfCheck: false,
            sourceQuestionRef: { id: s1!, rev: 1 } },
          { id: 'q2', kind: 'exact', prompt: q2Prompt, answers: ['1'], selfCheck: q2SelfCheck,
            sourceQuestionRef: { id: q2Source, rev: 1 }, ...(q2Concepts ? { conceptIds: q2Concepts } : {}) },
        ],
      },
    });
    await act.send('activity.setWorkspaceTeaching', 't' + k, { id: pid, expectedRev: 1, enabled: true });
    await act.send('activity.recordWorkbookPresentation', 'pm' + k, {
      id: mq('pm' + k), data: { kind: 'question', phase: 'permit', paper: { id: pid, rev: 2 }, items: ['q1', 'q2'] },
    });
    await act.send('activity.recordWorkbookPresentation', 'dp' + k, {
      id: mq('dp' + k), data: {
        kind: 'question', phase: 'displayed', paper: { id: pid, rev: 2 }, items: ['q1', 'q2'], permit: mq('pm' + k),
      },
    });
  };
  await savePaper(pMulti!, 'pm', s2!, 'S2?', false, [c1!]);
  await savePaper(pSc!, 'psc', s3!, 'S3?', true);
  await host.tx(tx => tx.withLearnerWrite(async tick => {
    for (const [k, pid, itemId] of [['fc1', pMulti!, 'q1'], ['fc2', pMulti!, 'q2'], ['fc3', pSc!, 'q1']] as const) {
      await storeSettledValue(tx, tick, {
        kind: 'publish', id: derivationId(stableId('m520mq', k)), previous: null,
        key: 'm520mq-' + k, slotType: 'predict.forecast', deriver: 'learner/retention-forecast@1',
        scope: { paperId: pid },
        value: {
          kind: 'value', value: {
            method: { id: 'cognition', version: '6.1' }, estimate: { kind: 'probabilistic', probability: 0.4 },
            input: {
              target: {
                paper: { id: pid, rev: 2 as Revision }, itemId, condition: 'same-item', gradingVersion: 'v1',
              },
              window: {
                requestedAt: new Date(t0 + DAY_MS).toISOString(), through: new Date(t0 + 20 * DAY_MS).toISOString(),
              },
              observedThrough: String(tick),
            },
          },
        },
        manifest: { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs: [] },
      }, { async onSlotChanged() {} });
    }
  }));
  for (const [k, aid, pid, dt, answers] of [
    ['am', aMulti!, pMulti!, 5, { q1: '1', q2: '999' }],
    ['asc', aSc!, pSc!, 6, { q1: '1', q2: '1' }],
  ] as const) {
    await act.send('activity.submitWorkbookAttempt', k, {
      id: aid, data: {
        paperId: pid, requestId: 'm520mq-' + k, submittedAt: new Date(t0 + dt * DAY_MS).toISOString(), answers,
      },
    });
    await act.send('activity.setWorkspaceTeaching', 't' + k, { id: aid, expectedRev: 1, enabled: true });
  }
  const curObj = await host.snapshot(tx => readCurrentLearningObject(
    tx, { kind: 'attempt', id: aMulti!, rev: 2, itemId: 'q2' }, () => true,
  ));
  expect(curObj?.basisDigest).toBeTruthy();
  const misContribs = [
    { origin: 'activity.workbookAttempt', source: { id: aMulti!, rev: 2 as Revision, accessEpoch: '1' as never },
      itemId: 'q2', conceptId: c1! },
    { origin: 'activity.workbookCorrection', source: { id: corr!, rev: 1 as Revision, accessEpoch: '0' as never },
      itemId: 'q2', conceptId: c1! },
    { origin: 'activity.studyTurn', source: { id: turn!, rev: 1 as Revision, accessEpoch: '0' as never },
      itemId: 'q2', conceptId: c1!, turnUses: ['teaching'] },
  ];
  await host.tx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, corr!, 'activity.workbookCorrection', {
      paperId: pMulti!, attempt: { id: aMulti!, rev: 2 }, itemId: 'q2', accessEpoch: '1',
      correctedAt: new Date(t0 + 6 * DAY_MS).toISOString(), correctedAnswer: '1', verdict: 'incorrect',
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, turn!, 'activity.studyTurn', {
      sessionId: mq('sess'), caseId: 'companion', answer: '原来符号看反了',
      currentObject: { kind: 'attempt', id: aMulti!, rev: 2, itemId: 'q2', basisDigest: curObj!.basisDigest },
    }, ['storage', 'teaching']);
    for (const c of misContribs) {
      await seedStudioFact(tx, tick, contributionId(c), 'learner.misconception', c, ['storage', 'teaching']);
    }
  }));
  using holdSpy = vi.spyOn(memoryHolds, 'listMemoryHolds');
  using flowSpy = vi.spyOn(organizerPlanning, 'planningFlow');
  const rep = await host.snapshot(tx => reconcileSurfaceOfferings(tx, { now, timeZone: tz, lookbackDays: 30 }));
  expect(holdSpy).toHaveBeenCalledTimes(1);
  expect(flowSpy.mock.calls.length).toBeLessThanOrEqual(1);
  expect([oTb.id, oWe.id, oMat.id].every(oid => rep.items.some(i => i.offeringId === oid))).toBe(true);
  holdSpy.mockClear();
  const misRead = await host.snapshot(tx => readMisconceptions(tx, learnerMisconceptions(tx, new Set())));
  expect(holdSpy).toHaveBeenCalledTimes(0);
  expect(new Set(misRead.items.flatMap(m => m.value.evidenceRefs.map(e => e.origin)))).toEqual(
    new Set(['activity.workbookAttempt', 'activity.workbookCorrection', 'activity.studyTurn']),
  );
  const itemS2 = rep.items.find(i => i.offeringId === o2!.id);
  const itemS3 = rep.items.find(i => i.offeringId === o3!.id);
  expect(itemS2).toMatchObject({
    domainCompleted: true,
    completionCredentials: [{ id: aMulti!, independence: 'independent' }],
    delayedIndependent: {
      status: 'measured',
      comparableSamples: [{ submissionId: aMulti!, score: 0, priorOrBaseline: 0.4, delta: -0.4 }],
    },
  });
  expect(itemS3).toMatchObject({
    domainCompleted: false, completionCredentials: [],
    delayedIndependent: { comparableSamples: [], assistedExcludedCount: 0 },
  });
  expect(rep.invariants.allZero).toBe(true);

  await host.tx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, mq('hold-goal'), 'companion.memoryHold', { target: goal!, held: true }, ['storage'])));
  holdSpy.mockClear();
  flowSpy.mockClear();
  await host.snapshot(tx => reconcileSurfaceOfferings(tx, { now, timeZone: tz, lookbackDays: 30 }));
  expect(holdSpy).toHaveBeenCalledTimes(1);
  expect(flowSpy.mock.calls.length).toBeLessThanOrEqual(1);
});

import { expect } from 'vitest';
import {
  commandId, derivationId, eraseOriginal, factId, recordCompletedEffect, storeSettledValue, type FactId, type Revision,
} from '@mangekyo/kernel/host-api';
import { helpExposureRequest } from '@mangekyo/module-activity/views/help-exposure-values';
import { recordSurfaceActivity } from '@mangekyo/module-companion/views/surface-activity';
import { DAY_MS } from '@mangekyo/module-learner/views/mastery';
import { localDay } from '@mangekyo/module-plan/views/validation';
import { mockProviderSettings, openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { researchSettingsId, stableId, studioHost, studioLearner } from '../../core/identity.ts';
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
  const [goal, tb, lk, p1, p2, mh, mi, aH, aI] =
    ['g', 'tb', 'lk', 'p1', 'p2', 'mh', 'mi', 'ah', 'ai'].map(id) as FactId[];
  await host.tx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, goal!, 'activity.studyGoal', { text: '目标', status: 'active' }, ['storage']);
    await seedStudioFact(tx, tick, mh!, 'activity.textMaterial', { title: '待暂缓', text: '文' });
    await seedStudioFact(tx, tick, mi!, 'activity.textMaterial', { title: '备好', text: '文' });
  }));
  const tbC = await act.sendAs('content.createTextbookPage', 'tb', { id: tb, clientEditSeq: 0,
    purpose: ['storage', 'teaching'],
    page: { title: '昨夜', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '要点' } }] } }, 'companion');
  await host.tx(tx => tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
    ownerKind: 'session', ownerId: tbC.commandId, stepKey: 'bg-tb',
    label: 'background-textbook-created-v1', input: {}, result: { at: now - 999 },
  })));
  const reg = (target: FactId, anchor: 'focus' | 'note' | 'shelf', k: string, at = now, intent?: 'review' | 'resume') =>
    host.lockedTx(tx => registerPreparedOffering(db, tx, mods, hooks,
      { target, anchor, hours: 168, source: 'overnight', now: at, requestKey: k, ...(intent ? { intent } : {}) }));
  const tbO = (await reg(tb!, 'focus', 'tb-o')) as { id: FactId };
  expect(await openOvernightDigest({ db, learner: studioLearner, now: () => now }).read()).toMatchObject({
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
    expect((await api('GET', '/api/metrics/surface-reconciliation')).body).toMatchObject({
      denominators: { confirmedVisibleExposures: 1, openedAfterVisible: 1, comparableDelayedIndependentSamples: 0 },
      delayedIndependent: {
        verdict: 'unknown', proxyGuard: { openIsLearning: false, wroteFactCountIsLearning: false },
      },
      invariants: { allZero: true },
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
  await reg(mh!, 'shelf', 'oh', now, 'review');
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
    await recordOfferingAccounting(tx, tick, { outcome: 'quality_failed', at: t0, reason: 'blind', source: 'faculty' });
    await recordOfferingAccounting(tx, tick, { outcome: 'budget_blocked', at: t0, reason: 'cap', source: 'faculty' });
    await storeSettledValue(tx, tick, { kind: 'publish', id: derivationId(stableId('m520-fc')), previous: null,
      key: 'm520-fc', slotType: 'predict.forecast', deriver: 'learner/retention-forecast@1', scope: { paperId: p2! },
      value: { kind: 'value', value: { method: { id: 'cognition', version: '6.1' },
        estimate: { kind: 'probabilistic', probability: 0.4 },
        input: {
          target: { paper: { id: p2!, rev: 2 as Revision }, itemId: 'q1', condition: 'same-item', gradingVersion: 'v1' },
          window: {
            requestedAt: new Date(t0 + DAY_MS).toISOString(), through: new Date(t0 + 20 * DAY_MS).toISOString(),
          },
          observedThrough: String(tick) } } },
      manifest: { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs: [] },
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
  for (const [k, aid, pid, dt] of [['ah', aH!, p1!, 2], ['ai', aI!, p2!, 5]] as const) {
    await act.send('activity.submitWorkbookAttempt', k, { id: aid, data: { paperId: pid, requestId: 'm520-req-' + k,
      submittedAt: new Date(t0 + dt * DAY_MS).toISOString(), answers: { q1: '1' } } });
    await act.send('activity.setWorkspaceTeaching', 't' + k, { id: aid, expectedRev: 1, enabled: true });
  }
  const rep = await host.snapshot(tx => reconcileSurfaceOfferings(tx, {
    now: now + 5 * 3600_000, timeZone: tz, lookbackDays: 30,
    opportunitySamples: [{ goal: goal!, intentKey: o2a!.intentKey, suitable: true },
      { goal: goal!, intentKey: o1!.intentKey, suitable: false }] }));
  expect(rep).toMatchObject({
    denominators: { confirmedVisibleExposures: 4, comparableDelayedIndependentSamples: 1, assistedExcludedSamples: 1 },
    delayedIndependent: { verdict: 'unknown', comparableSampleCount: 1, assistedExcludedCount: 1,
      observedMeanDelta: 0.6, duplicateOutcomeCount: 0 },
    opportunityEval: { status: 'measured', precision: 0.5, recall: 1 },
    invariants: { unauthorizedPresentations: 0, repushedAfterRejection: 0, focusHijacks: 0,
      crossDeviceDuplicateActiveExposures: 0, duplicateLearningOutcomeCredits: 0, allZero: true },
  });
  expect([rep.rates.wrongTimingRate, rep.rates.restoreRate, evaluateOpportunitySamples([], new Set()).status])
    .toEqual([0.25, 0.25, 'unknown']);
  expect([rep.accounting.missingBasis.count, rep.accounting.budgetBlocked.count, rep.accounting.qualityFailed.count,
    rep.accounting.preparedNotShown.count, rep.accounting.shownUnused.count].every(n => n >= 1)).toBe(true);
  await eraseOriginal(db, { learner: studioLearner }, { actor: 'learner', confirmed: true,
    requestId: commandId(stableId('m520-er')), root: mi!, expectedRev: 1 },
  async () => ({ ids: [mi!], commandTypes: [], hasObject: false }), async () => {});
  expect((await openSurfaceReconciliation(db).read()).invariants.duplicateLearningOutcomeCredits).toBe(0);
});

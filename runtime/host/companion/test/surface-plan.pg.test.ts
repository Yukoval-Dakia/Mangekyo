import { mockProviderSettings, openStudioTestConfig } from './fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { expect } from 'vitest';
import { createToolResultArchive, validateToolSpecArgs } from '@mangekyo/executor-agent-platform';
import { offeringTools } from '../../research/offering-tools.ts';
import { factId, stableId } from '@mangekyo/kernel/host-api';
import { manageOffering, prepareOffering, readOffering } from '@mangekyo/module-companion/views/offering';
import { structuredClaim } from '@mangekyo/module-companion/views/claim';
import { surfacePlan, type SurfaceInput } from '@mangekyo/module-companion/views/surface-plan';
import { studioHost, studioLearner, teachingRead, toWitness } from '../../core/identity.ts';
import { createLearnerContextAssembler } from '../../knowledge/learner-context.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { readTodayC5Signals } from '../../knowledge/organizer-planning.ts';
import { permitsOffering, surfaceBoundary } from '../../research/surface-policy.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';

studioPgTest('MAN-632 offering errors disclose no targets and guide only a read', async db => {
  const target = stableId('guide-page');
  await studioHost(db).tx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, stableId('guide-goal'), 'activity.studyGoal', { text: 'goal' }, ['storage']);
    await seedStudioFact(tx, tick, target, 'content.textbookPage', {
      title: 'private-title', basis: [],
      blocks: [{ id: 'one', parentId: null, body: { kind: 'text', text: 'private' } }],
    });
  }));
  let granted = true;
  const specs = offeringTools(db, {
    run: 'guide', background: false, known: id => id === target, maySend: () => granted,
    authorize: async () => {}, track: () => {},
  });
  const invoke = async (index: number, args: Record<string, unknown>) => {
    const spec = specs[index]!;
    const out = validateToolSpecArgs(spec, args) ?? await spec.execute(args, {
      step: 1, round: 0, callId: 'one', archive: createToolResultArchive(), priorRead: Promise.resolve(),
    });
    if (typeof out === 'string' || !('content' in out)) throw new Error('Missing receipt');
    const result = JSON.parse(out.content);
    if (!result.ok) {
      expect(result).toMatchObject({ field: expect.any(String), next: { tool: 'find_tools' } });
      expect(out.content).not.toContain(target);
      expect(out.content).not.toContain('private-title');
    }
    return result;
  };
  expect((await invoke(0, { target: '?' })).code).toBe('invalid_args');
  expect((await invoke(0, { target: stableId('unknown') })).code).toBe('evidence_not_opened');
  const result = await invoke(0, { target });
  expect(result.ok).toBe(true);
  const { basis, intent, expectedRev } = result.data;
  const args = { target, intent, expectedRev, basis, op: 'withdraw' };
  expect((await invoke(1, { ...args, expectedRev: 10 })).code).toBe('version_conflict');
  expect((await invoke(1, { ...args, basis: 'expired' })).code).toBe('basis_stale');
  expect(await invoke(1, args)).toMatchObject({ code: 'not_found', candidates: [] });
  granted = false;
  expect((await invoke(1, args)).code).toBe('access_revoked');
});

studioPgTest('MAN-517/518 保护与撤权原位退场，双端争租、幂等可见与并发撤销', async db => {
  const host = studioHost(db);
  const target = factId(stableId('source'));
  await host.tx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, target, 'activity.submission', {})));
  const goal = factId(stableId('goal'));
  await host.tx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, goal, 'activity.studyGoal', { text: '复习' }, ['storage']);
    await seedStudioFact(tx, tick, stableId('assertion'), 'companion.memoryAssertion', { scope: { object: target } }, ['storage']);
    await seedStudioFact(tx, tick, stableId('hold'), 'companion.memoryHold', { held: true, target: stableId('assertion') });
  }));
  const input = await host.snapshot(async tx => {
    const source = await teachingRead(tx).fact(target, { mode: 'following' });
    return prepareOffering(tx, {
      goal, target, intent: 'review', validFrom: 0, expiresAt: Date.now() + 60_000,
      artifact: { primary: { kind: 'evidence', refs: [target], actions: [] }, fallback: null, preparedAt: 0 },
      placement: { anchor: 'focus', group: 0, order: 0, prominence: 'high', density: 'compact' },
    }, { facts: [toWitness(source)], slots: [] }, 0);
  });
  const { sendAs } = studioTestCommands(db, await loadStudioTestModules('companion'), 'surface', 'teaching');
  await sendAs(manageOffering, 'create', input, 'companion');
  const { id, revision } = input.value;
  const read = () => host.snapshot(tx => readOffering(tx, id, 1));
  const options: SurfaceInput = {
    now: 1, timeZone: 'UTC', taper: null, carePaused: false, base: [], protected: [], event: 'arrival',
    candidates: [], device: { online: true, supports: ['evidence'] },
    attention: { modelAvailable: true, budgetAvailable: true, leases: [{ id, revision, until: 5 }], subscriptions: [] },
  };
  expect(surfacePlan(options).slots).toEqual([]);
  const ready = { ...options, candidates: [(await read())!] };
  expect(surfacePlan({ ...ready, protected: ['selection'] }).slots).toEqual([]);
  const previous = surfacePlan(ready);
  expect(previous.slots).toMatchObject([{ anchor: 'focus', item: { id } }]);
  expect(surfacePlan(ready).planRevision).toBe(previous.planRevision);
  const config = openStudioTestConfig('surface-');
  const settings = mockProviderSettings();
  config.writeSettings(settings);
  config.writeAccess({ version: 1, routes: { default: {
    enabled: true, baseUrl: settings.baseUrl, protocol: settings.protocol, revision: 'surface', credentialRevision: 'rev-1',
  } } });
  const server = await startStudioHttp(db, {});
  try {
    const api = studioJsonApi<Record<string, unknown>>(server.origin);
    const path = '/api/surface-plan';
    const context = { surface: 'today', anchor: 'focus', event: 'arrival', protected: '', online: 'true', supports: 'evidence' };
    expect(await api('GET', path)).toMatchObject({ status: 200, body: expect.not.objectContaining({ claimable: expect.anything() }) });
    await mutateFactAccess(db, stableId('hold'), { retract: true });
    const { body } = await api('GET', path);
    expect(body).toMatchObject({ slots: [], claimable: { id, revision } });
    const request = { id, revision, context, planRevision: body.planRevision };
    const claim = (requestId: string) => api('POST', path + '/claim', { ...request, requestId });
    const both = await Promise.all([claim('device-a'), claim('device-b')]);
    expect(both.map(r => r.status).sort()).toEqual([200, 409]);
    const winner = both.find(r => r.status === 200)!.body;
    const visible = { ...request, leaseId: winner.leaseId, requestId: 'visible-1' };
    expect((await api('POST', path + '/visible', visible)).status).toBe(200);
    expect((await api('POST', path + '/visible', visible)).body.duplicate).toBe(true);
    const reject = await api('POST', path + '/feedback', { action: 'reject', previous: winner.previous, requestId: 'reject-1' });
    expect(reject.status).toBe(200);
    expect((await api('GET', '/api/memory/overview')).body).toMatchObject({
      categories: { refusal: [{ id: reject.body.directiveId, mayTeach: true, actions: { undo: expect.anything() } }] },
    });
    const undo = (requestId: string) => api('POST', path + '/feedback', { action: 'undo', directiveId: reject.body.directiveId, requestId });
    expect((await Promise.all([undo('reopen-a'), undo('reopen-b')])).map(r => r.status).sort()).toEqual([200, 409]);
    expect((await api('GET', path)).body.claimable).toBeUndefined();
  } finally {
    await server.close();
    config.close();
  }
  await mutateFactAccess(db, target, { bumpEpoch: true });
  expect(await read()).toBeUndefined();
  expect(surfacePlan({ ...options, previous, protected: ['reading'] }).slots).toEqual([{ anchor: 'focus', exit: 'unavailable' }]);
});

studioPgTest('MAN-619 节奏文本不变性及今天与呈递策略对结构化与遗留拒绝/暂停一致', async db => {
  const host = studioHost(db);
  const [activity, plan, companion] = await loadStudioTestModules('activity', 'plan', 'companion');
  const now = '2026-12-18T12:00:00.000Z', nowMs = Date.parse(now), both = ['storage', 'teaching'];
  const id = (k: string) => factId(stableId('m619', k));
  const [goal, turn, cA, cB] = [id('g'), id('t'), id('a'), id('b')];
  const seed = (fid: ReturnType<typeof factId>, type: string, data: Record<string, unknown>, p = both) =>
    host.tx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, fid, type, data, p)));
  const concept = (title: string) => ({ kind: 'concept', title, body: title, tags: [], links: [], basis: [] });
  await seed(goal, 'activity.studyGoal', { text: '目标' }, ['storage']);
  await seed(turn, 'activity.studyTurn',
    { sessionId: turn, caseId: 'companion', memoryVersion: 1, workspaceRevision: 'w1', answer: '不要推A' }, ['teaching']);
  await seed(cA, 'activity.workspaceEntry', concept('力学基础'));
  await seed(cB, 'activity.workspaceEntry', concept('力学基础拓展'));
  const pace = (query: string, entry?: 'curiosity_drawer') => host.snapshot(tx => createLearnerContextAssembler(tx, {
    pacing: { carePaused: false, sameProblemStuckRounds: 0, ...(entry ? { explorationEntry: entry } : {}) },
  }).assemble({ surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'],
    query, recipientCheck: async () => true, now, timeZone: 'UTC' }));
  const qs = ['为什么月亮会变圆？', '【好奇心旷野】为什么月亮会变圆？', '【标题】「我不是看不懂」What if?'];
  expect((await Promise.all(qs.map(q => pace(q)))).map(r => r.dialoguePacing))
    .toEqual(['gentle_probe', 'gentle_probe', 'gentle_probe']);
  expect((await pace(qs[0]!, 'curiosity_drawer')).dialoguePacing).toBe('free_coexplore');
  const mkOffer = async (t: ReturnType<typeof factId>) => {
    const input = await host.snapshot(async tx => prepareOffering(tx, {
      goal, target: t, intent: 'resume', validFrom: 0, expiresAt: nowMs + 60_000,
      artifact: { primary: { kind: 'evidence', refs: [t], actions: [] }, fallback: null, preparedAt: 0 },
      placement: { anchor: 'focus', group: 0, order: 0, prominence: 'high', density: 'compact' },
    }, { facts: [toWitness(await teachingRead(tx).fact(t, { mode: 'following' }))], slots: [] }, 0));
    const cmd = studioTestCommands(db, [companion], `m619-${t}`, 'teaching');
    await cmd.sendAs(manageOffering, 'create', input, 'companion');
    return (await host.snapshot(tx => readOffering(tx, input.value.id, nowMs)))!;
  };
  const [offA, offB] = [await mkOffer(cA), await mkOffer(cB)];
  const org = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => now);
  const check = () => Promise.all([org.today(new URLSearchParams({ timeZone: 'UTC' })), host.snapshot(async tx => {
    const b = await surfaceBoundary(tx, nowMs, 'UTC');
    return [await permitsOffering(tx, offA, b), await permitsOffering(tx, offB, b)] as const;
  })]);
  const claim = (refusal: Record<string, unknown>) => structuredClaim({
    action: 'remember', origin: 'turn', category: 'refusal', authority: 'directive', text: '不要推A',
    scope: { kind: 'general' }, valid_until: null, supersedes: null,
    refusal: { reopen_condition: { kind: 'learner_request' }, ...refusal },
    evidence_refs: [{ id: turn, rev: 1, accessEpoch: '0', start: 0, excerpt: '不要推A' }],
  });
  const rScoped = factId(stableId('m619-s')), pHeld = id('p-held'), cHeld = id('c-held'), rBad = id('r-bad');
  await seed(pHeld, 'learner.preference', { text: '听学', tags: [], scope: {},
    signals: { preferredFormat: 'audio', eveningCutoffHour: 21 } });
  await seed(cHeld, 'companion.claim', structuredClaim({
    action: 'remember', origin: 'turn', category: 'preference', authority: 'directive', text: '不要推A',
    scope: { kind: 'general' }, valid_until: null, supersedes: null, signals: { optimalStopMinutes: 40 },
    evidence_refs: [{ id: turn, rev: 1, accessEpoch: '0', start: 0, excerpt: '不要推A' }],
  }));
  await seed(id('h-p'), 'companion.memoryHold', { target: pHeld, held: true }, ['storage']);
  await seed(id('h-c'), 'companion.memoryHold', { target: cHeld, held: true }, ['storage']);
  const sigHeld = (await host.snapshot(tx => readTodayC5Signals(tx, now, 'UTC'))).signals;
  expect(sigHeld).toMatchObject({ preferredFormat: null, eveningCutoffHour: null, optimalStopMinutes: null });
  await seed(rScoped, 'companion.claim', claim({ goal: 'g', intent_key: 'k', target_ids: [cA] }));
  const [t1, p1] = await check();
  expect([p1, t1.items.map(i => i.candidate.open?.id)]).toEqual([[false, true], [cB]]);
  await mutateFactAccess(db, rScoped, { purpose: ['storage'] });
  const [t1s, p1s] = await check();
  const sOnly = (await host.snapshot(tx => readTodayC5Signals(tx, now, 'UTC'))).signals;
  expect([p1s, t1s.items.map(i => i.candidate.open?.id), sOnly.refusalNotices]).toEqual([[false, true], [cB], []]);
  await mutateFactAccess(db, rScoped, { purpose: both });
  await mutateFactAccess(db, turn, { purpose: ['storage'] });
  const [t1t, p1t] = await check();
  expect([p1t, t1t.items.map(i => i.candidate.open?.id)]).toEqual([[false, true], [cB]]);
  await seed(rBad, 'companion.claim', { version: 1, category: 'refusal', authority: 'directive', action: 'remember',
    scope: { kind: 'general' },
    refusal: { target_ids: [cA], reopen_condition: { kind: 'at', at: '2020-01-01T00:00:00.000Z' } } });
  const [tBad, pBad] = await check();
  expect([pBad, tBad.items]).toEqual([[false, false], []]);
  await mutateFactAccess(db, rBad, { retract: true });
  await mutateFactAccess(db, turn, { purpose: both });
  const rLegacy = factId(stableId('m619-legacy'));
  await seed(rLegacy, 'companion.claim', claim({ goal: '不要推A', intent_key: 'legacy-skip' }));
  const [t2, p2] = await check();
  expect([p2, t2.items]).toEqual([[false, false], []]);
  await mutateFactAccess(db, rLegacy, { retract: true });
  await seed(factId(stableId('care-pause', studioLearner)), 'companion.carePause',
    { reason: '遗留暂停', resumedAt: '   ' }, ['storage']);
  const [t3, p3] = await check();
  expect([p3, t3.paused, t3.items]).toEqual([[false, false], true, []]);
});

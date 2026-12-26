import { openStudioTestConfig, writeAuthorizedRoute } from './fixtures/studio-config.ts';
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
import { mutateFactAccess, seedStudioFacts, studioPgTest } from './fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { conceptId, fixture, paperId } from '../../classroom-workbook/test/workbook-evidence.ts';
import { offeringHead } from '@mangekyo/module-companion/views/surface-activity';

type Db = Parameters<typeof studioHost>[0];
const path = '/api/surface-plan';

function surfaceConfig() {
  const config = openStudioTestConfig('surface-');
  writeAuthorizedRoute(config, {}, 'surface');
  return { [Symbol.dispose]: config.close };
}

function surfaceClient(origin: string, supports: string) {
  const api = studioJsonApi<Record<string, unknown>>(origin);
  const plan = () => api('GET', path);
  const ticket = async (id: string, revision: number) => {
    const { body } = await plan();
    expect(body.claimable).toMatchObject({ id, revision });
    const context = { surface: 'today', anchor: 'focus', event: 'arrival', protected: '', online: 'true', supports };
    const request = { id, revision, context, planRevision: body.planRevision };
    const claim = (requestId: string) => api('POST', path + '/claim', { ...request, requestId });
    const visible = (leaseId: unknown, requestId: string) =>
      api('POST', path + '/visible', { ...request, leaseId, requestId });
    return { body, claim, visible };
  };
  return { api, plan, ticket };
}

async function createOffering(db: Db, goal: ReturnType<typeof factId>, target: ReturnType<typeof factId>,
  intent: 'resume' | 'review', now: number, run: string) {
  const input = await studioHost(db).snapshot(async tx => prepareOffering(tx, {
    goal, target, intent, validFrom: 0, expiresAt: now + 60_000,
    artifact: { primary: { kind: 'evidence', refs: [target], actions: [] }, fallback: null, preparedAt: 0 },
    placement: { anchor: 'focus', group: 0, order: 0, prominence: 'high', density: 'compact' },
  }, { facts: [toWitness(await teachingRead(tx).fact(target, { mode: 'following' }))], slots: [] }, 0));
  const cmd = studioTestCommands(db, await loadStudioTestModules('companion'), run, 'teaching');
  await cmd.sendAs(manageOffering, 'create', input, 'companion');
  return input.value;
}

function offeringCall(db: Db, run: string, target: string,
  options: Partial<Pick<Parameters<typeof offeringTools>[1], 'maySend' | 'track'>>) {
  const specs = offeringTools(db, {
    run, background: false, known: id => id === target, maySend: () => true,
    authorize: async () => {}, track: () => {}, ...options,
  });
  return async (index: number, input: Record<string, unknown> = {}) => {
    const spec = specs[index]!;
    const args = { target, ...input };
    const out = validateToolSpecArgs(spec, args) ?? await spec.execute(args, {
      step: index + 1, round: 0, callId: 'one', archive: createToolResultArchive(), priorRead: Promise.resolve(),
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
}

studioPgTest('MAN-632 offering errors disclose no targets and guide only a read', async db => {
  const target = stableId('guide-page');
  await seedStudioFacts(db, [
    [stableId('guide-goal'), 'activity.studyGoal', { text: 'goal' }, ['storage']],
    [target, 'content.textbookPage', {
      title: 'private-title', basis: [],
      blocks: [{ id: 'one', parentId: null, body: { kind: 'text', text: 'private' } }],
    }],
  ]);
  let granted = true;
  const invoke = offeringCall(db, 'guide', target, { maySend: () => granted });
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

studioPgTest('MAN-539 无认知槽的独立原答可登记复习，领用后撤权失效', async db => {
  const { host, workbook, firstAnswer } = await fixture(db);
  const goal = factId(stableId('review-goal'));
  await seedStudioFacts(db, [[goal, 'activity.studyGoal', { text: '复习' }, ['storage']]]);
  const tracked = new Set<string>();
  const invoke = offeringCall(db, 'review', conceptId, { track: fact => tracked.add(fact.ref.id) });
  expect((await invoke(0)).ok).toBe(false);
  const first = await firstAnswer();
  await workbook.setTeaching(paperId, first, { paperRev: 1, attemptRev: 1, enabled: true });
  const inspected = await invoke(0);
  expect(inspected).toMatchObject({ ok: true, data: { intent: 'review', expectedRev: 0 } });
  expect([...tracked]).toEqual(expect.arrayContaining([first, paperId, conceptId]));
  const { intent, expectedRev, basis } = inspected.data;
  expect(await invoke(1, { intent, expectedRev, basis, op: 'upsert', anchor: 'focus', hours: 2 }))
    .toMatchObject({ ok: true });
  const { id } = await host.snapshot(tx => offeringHead(tx, goal, conceptId, 'review'));
  const read = () => host.snapshot(tx => readOffering(tx, id, Date.now()));
  expect(await read()).toMatchObject({ target: conceptId, intent: 'review' });
  expect(await host.snapshot(async tx => permitsOffering(tx, (await readOffering(tx, id, Date.now()))!,
    await surfaceBoundary(tx, Date.now(), 'UTC')))).toBe(true);
  {
    using _config = surfaceConfig();
    await using server = await startStudioHttp(db, {});
    const { claim, visible } = await surfaceClient(server.origin, 'evidence,reminder').ticket(id, 1);
    const result = await claim('claim-review');
    expect(result.status).toBe(200);
    expect((await visible(result.body.leaseId, 'show-review')).status).toBe(200);
  }
  await mutateFactAccess(db, first, { purpose: ['storage'], bumpEpoch: true });
  expect(await read()).toBeUndefined();
  expect((await invoke(0)).ok).toBe(false);
});

studioPgTest('MAN-517/518 保护与撤权原位退场，双端争租、幂等可见与并发撤销', async db => {
  const host = studioHost(db);
  const [target, goal] = [factId(stableId('source')), factId(stableId('goal'))];
  await seedStudioFacts(db, [
    [target, 'activity.textMaterial', { title: '复习材料', text: '要点' }],
    [goal, 'activity.studyGoal', { text: '复习' }, ['storage']],
    [stableId('assertion'), 'companion.memoryAssertion', { scope: { object: target } }, ['storage']],
    [stableId('hold'), 'companion.memoryHold', { held: true, target: stableId('assertion') }],
  ]);
  const { id, revision } = await createOffering(db, goal, target, 'review', Date.now(), 'surface');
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
  {
    using _config = surfaceConfig();
    await using server = await startStudioHttp(db, {});
    const client = surfaceClient(server.origin, 'evidence');
    const { api, plan } = client;
    expect(await plan()).toMatchObject({
      status: 200, body: expect.not.objectContaining({ claimable: expect.anything() }),
    });
    await mutateFactAccess(db, stableId('hold'), { retract: true });
    const { body, claim, visible } = await client.ticket(id, revision);
    expect(body.slots).toEqual([]);
    const both = await Promise.all([claim('device-a'), claim('device-b')]);
    expect(both.map(r => r.status).sort()).toEqual([200, 409]);
    const winner = both.find(r => r.status === 200)!.body;
    expect((await visible(winner.leaseId, 'visible-1')).status).toBe(200);
    expect((await visible(winner.leaseId, 'visible-1')).body.duplicate).toBe(true);
    const reject = await api('POST', path + '/feedback', { action: 'reject', previous: winner.previous, requestId: 'reject-1' });
    expect(reject.status).toBe(200);
    expect((await api('GET', '/api/memory/overview')).body).toMatchObject({
      categories: { refusal: [{ id: reject.body.directiveId, mayTeach: true, actions: { undo: expect.anything() } }] },
      memoryNetwork: { directives: { items: [{
        id: reject.body.directiveId, origin: 'learner', feedback: { surface: 'today', title: '复习材料' },
      }] } },
    });
    const undo = (requestId: string) => api('POST', path + '/feedback', { action: 'undo', directiveId: reject.body.directiveId, requestId });
    expect((await Promise.all([undo('reopen-a'), undo('reopen-b')])).map(r => r.status).sort()).toEqual([200, 409]);
    expect((await plan()).body.claimable).toBeUndefined();
  }
  await mutateFactAccess(db, target, { bumpEpoch: true });
  expect(await read()).toBeUndefined();
  expect(surfacePlan({ ...options, previous, protected: ['reading'] }).slots).toEqual([{ anchor: 'focus', exit: 'unavailable' }]);
});

studioPgTest('MAN-619 节奏文本不变性及今天与呈递策略对结构化与遗留拒绝/暂停一致', async db => {
  const host = studioHost(db);
  const [activity, plan] = await loadStudioTestModules('activity', 'plan');
  const now = '2026-12-18T12:00:00.000Z', nowMs = Date.parse(now), both = ['storage', 'teaching'];
  const id = (k: string) => factId(stableId('m619', k));
  const [goal, turn, cA, cB] = [id('g'), id('t'), id('a'), id('b')];
  const seed = (fid: string, type: string, data: Record<string, unknown>, p = both) =>
    seedStudioFacts(db, [[fid, type, data, p]]);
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
  const mkOffer = async (target: ReturnType<typeof factId>) => {
    const offer = await createOffering(db, goal, target, 'resume', nowMs, `m619-${target}`);
    return (await host.snapshot(tx => readOffering(tx, offer.id, nowMs)))!;
  };
  const [offA, offB] = [await mkOffer(cA), await mkOffer(cB)];
  const org = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => now);
  const check = () => Promise.all([org.today(new URLSearchParams({ timeZone: 'UTC' })), host.snapshot(async tx => {
    const b = await surfaceBoundary(tx, nowMs, 'UTC');
    return [await permitsOffering(tx, offA, b), await permitsOffering(tx, offB, b)] as const;
  })]);
  const directive = {
    action: 'remember', origin: 'turn', authority: 'directive', text: '不要推A',
    scope: { kind: 'general' }, valid_until: null, supersedes: null,
    evidence_refs: [{ id: turn, rev: 1, accessEpoch: '0', start: 0, excerpt: '不要推A' }],
  } as const;
  const claim = (refusal: Record<string, unknown>) => structuredClaim({
    ...directive, category: 'refusal', refusal: { reopen_condition: { kind: 'learner_request' }, ...refusal },
  });
  const rScoped = factId(stableId('m619-s')), pHeld = id('p-held'), cHeld = id('c-held'), rBad = id('r-bad');
  await seed(pHeld, 'learner.preference', { text: '听学', tags: [], scope: {},
    signals: { preferredFormat: 'audio', eveningCutoffHour: 21 } });
  await seed(cHeld, 'companion.claim', structuredClaim({
    ...directive, category: 'preference', signals: { optimalStopMinutes: 40 },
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

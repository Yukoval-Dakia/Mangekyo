import { mockProviderSettings, openStudioTestConfig } from './fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { expect } from 'vitest';
import { createToolResultArchive, validateToolSpecArgs } from '@mangekyo/executor-agent-platform';
import { offeringTools } from '../../research/offering-tools.ts';
import { factId, stableId } from '@mangekyo/kernel/host-api';
import { manageOffering, prepareOffering, readOffering } from '@mangekyo/module-companion/views/offering';
import { surfacePlan, type SurfaceInput } from '@mangekyo/module-companion/views/surface-plan';
import { studioHost, teachingRead, toWitness } from '../../core/identity.ts';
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

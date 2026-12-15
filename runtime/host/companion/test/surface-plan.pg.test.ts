import { expect } from 'vitest';
import { factId, stableId } from '@mangekyo/kernel/host-api';
import { manageOffering, prepareOffering, readOffering } from '@mangekyo/module-companion/views/offering';
import { surfacePlan, type SurfaceInput } from '@mangekyo/module-companion/views/surface-plan';
import { studioHost, teachingRead, toWitness } from '../../core/identity.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';

studioPgTest('MAN-517 空态、受保护、接管与撤权原位退场', async db => {
  const host = studioHost(db);
  const target = factId(stableId('source'));
  await host.tx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, target, 'activity.submission', {})));
  const input = await host.snapshot(async tx => {
    const source = await teachingRead(tx).fact(target, { mode: 'following' });
    return prepareOffering(tx, {
      goal: factId(stableId('goal')), target, intent: 'review', validFrom: 0, expiresAt: 10,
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
  await mutateFactAccess(db, target, { bumpEpoch: true });
  expect(await read()).toBeUndefined();
  expect(surfacePlan({ ...options, previous, protected: ['reading'] }).slots).toEqual([{ anchor: 'focus', exit: 'unavailable' }]);
});

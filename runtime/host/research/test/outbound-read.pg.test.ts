import { expect } from 'vitest';
import { factId, learnerId, type FactSnapshot } from '@mangekyo/kernel/host-api';
import { stableId, studioLearner, teachingRead } from '../../core/identity.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { recheckFactBasis } from '../research-shared.ts';

studioPgTest('MAN-679 rejects foreign or denied model witnesses and a grant lost between reads', async db => {
  const scope = { learner: studioLearner };
  const ids = ['first', 'second'].map(key => factId(stableId('outbound', key)));
  const modules = await loadStudioTestModules('activity');
  const { send } = studioTestCommands(db, modules, 'outbound', 'storage');
  const grant = (id: string, expectedRev: number, enabled: boolean) =>
    send('activity.setWorkspaceTeaching', id + expectedRev, { id, expectedRev, enabled });
  for (const id of ids) {
    await send('activity.saveWorkspaceEntry', id, {
      id, entry: { kind: 'concept', title: id, body: id, tags: [], links: [] }, basis: [],
    });
  }
  const [first, second] = await db.snapshot(scope, tx =>
    Promise.all(ids.map(id => teachingRead(tx).fact(id, { mode: 'following' }))));
  const stale = { status: 409, responseCode: 'basis_stale' };
  const verify = (fact: FactSnapshot, allowed: boolean) => db.snapshot(scope, tx =>
    recheckFactBasis(tx, 'teaching', [fact], () => allowed));
  await expect(verify(first!, true)).resolves.toMatchObject({ purpose: 'teaching', recipient: 'model' });
  await expect(db.snapshot(scope, tx => recheckFactBasis(tx, 'background-research', [first!], () => true)))
    .rejects.toMatchObject(stale);
  await expect(verify(first!, false)).rejects.toMatchObject(stale);
  const learner = learnerId(stableId('other'));
  await expect(verify({ ...first!, ref: { ...first!.ref, learner } }, true)).rejects.toMatchObject(stale);
  const delivered: string[] = [];
  await expect(db.snapshot(scope, tx => recheckFactBasis(tx, 'teaching', [first!, second!], () => true, {
    async check(_, fact) {
      delivered.push(fact.ref.id);
      if (fact.ref.id === first!.ref.id) {
        await grant(second!.ref.id, second!.ref.rev, false);
        await grant(second!.ref.id, second!.ref.rev + 1, true);
      }
    },
  }))).rejects.toMatchObject(stale);
  expect(delivered).toEqual([first!.ref.id]);
  await db.tx(scope, tx => tx.withLearnerWrite(tick => seedStudioFact(
    tx, tick, stableId('hold', first!.ref.id), memoryHoldType, { held: true, target: first!.ref.id }, ['storage'],
  )));
  await expect(verify(first!, true)).rejects.toMatchObject(stale);
});

import { expect, it } from 'vitest';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { stableId, studioHost, studioLearner } from '../identity.ts';
import { teachingErasure } from '../intake-lifecycle.ts';

it('follows indirect mounts in discovery order and erases just the linked teaching artifacts', { timeout: 15_000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const id = (key: string) => stableId('intake-dependents', key);
    const [child, parent, sibling] = [id('a'), id('b'), id('c')].sort() as [string, string, string];
    const root = id('root');
    const session = id('session');
    const turn = id('turn');
    const mount = id('mount');
    const calc = id('calc');
    const annotation = id('annotation');
    const result = await studioHost(db).lockedTx(async tx => {
      await tx.withLearnerWrite(async tick => {
        await seedStudioFact(tx, tick, turn, 'activity.studyTurn', { sessionId: session });
        await seedStudioFact(tx, tick, mount, 'content.mountedArtifact', { turnId: turn });
        await seedStudioFact(tx, tick, sibling, 'activity.shadowObservation', { mountId: mount });
        await seedStudioFact(tx, tick, parent, 'activity.shadowObservation', { mountId: mount });
        await seedStudioFact(tx, tick, child, 'activity.shadowObservation', {
          mountId: parent, calcBindings: [null, { artifactId: calc }],
        });
        await seedStudioFact(tx, tick, calc, 'activity.calcArtifact', {});
        await seedStudioFact(tx, tick, annotation, 'activity.passageAnnotation', { basis: [null, { id: root }] });
        await seedStudioFact(tx, tick, id('unrelated'), 'content.calcArtifact', { sourceIds: [null, session] });
        await seedStudioFact(tx, tick, id('other'), 'content.mountedArtifact', { manifest: { inputs: [{ kind: 'slot', id: root }] } });
      });
      return teachingErasure.dependents!(tx, studioLearner, [root], [root], [session]);
    });
    expect(result).toEqual([mount, parent, sibling, child, turn, annotation, calc]);
  }, { postgres: false }));

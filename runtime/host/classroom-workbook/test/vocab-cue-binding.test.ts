import type { Db } from '@mangekyo/kernel/host-api';
import { vocabCueDeriver } from '@mangekyo/module-learner/views/vocab-cue-values';
import { expect, it } from 'vitest';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { stableId, studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { openVocabCueHost } from '../library.ts';

it('MAN-218 binds vocabulary cues to the supplied learner module before any read or write', async () => {
  const unavailable = (): never => { throw new Error('Unexpected database access'); };
  const db: Db = { query: unavailable, schemaTransaction: unavailable, snapshot: unavailable, tx: unavailable, close: unavailable };
  const learner = await studioModule('learner');
  expect(() => openVocabCueHost(db, learner)).not.toThrow();
  const derivers = new Map(learner.derivers);
  expect(derivers.delete(vocabCueDeriver)).toBe(true);
  expect(() => openVocabCueHost(db, { ...learner, derivers })).toThrow(vocabCueDeriver);
});

it('MAN-91 词汇按原材料修订核验，来源撤权后不再进入其他材料的统计', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const cues = openVocabCueHost(db, await studioModule('learner'));
    const source = stableId('cue-source');
    const target = stableId('cue-target');
    await studioHost(db).lockedTx(tx => tx.withLearnerWrite(async tick => {
      for (const id of [source, target]) {
        await seedStudioFact(tx, tick, id, 'activity.textMaterial', { title: id, text: 'Open books' }, ['storage', 'teaching']);
      }
    }));
    await cues.mark({ requestId: 'original-word', materialId: source, materialRev: 1, word: 'open', offset: 0, state: 'known' });
    const list = async () => (await cues.list([target, source, target])).cues;
    expect((await list())[target]).toMatchObject({ kind: 'evidence', summary: { known: 1, unknown: 1 } });
    await mutateFactAccess(db, source, { purpose: ['storage'], bumpEpoch: true });
    expect(await list()).toEqual({ [target]: expect.objectContaining({ kind: 'insufficient' }) });
    expect(await cues.read(source)).toMatchObject({ kind: 'insufficient', consideredCueIds: [] });
    await expect(cues.read(stableId('missing'))).rejects.toMatchObject({ status: 404 });
  }, { postgres: false });
}, 20_000);

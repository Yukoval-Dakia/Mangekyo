import type { Db } from '@mangekyo/kernel/host-api';
import { vocabCueDeriver } from '@mangekyo/module-learner/views/vocab-cue-values';
import { expect, it } from 'vitest';
import { studioModule } from '../../core/identity.ts';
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

import { expect, it } from 'vitest';
import { factId, FactReadDeniedError, type Revision, type Tick } from '@mangekyo/kernel/host-api';
import { isDenialReason, isFactUnavailableOrDenied } from '@mangekyo/module-activity/views/validation';
import { isTextbookPulseUnavailable } from '@mangekyo/module-activity/views/textbook-pulse-evidence';
import { readWorkbookAppealGrade } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { readLearningSdk } from '../../companion/learning-sdk.ts';
import { seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { priorDiscussion } from '../../knowledge/discussion-history.ts';
import { reopenLiftPairs } from '../playbook-lift-runner.ts';

it('MAN-679 handles optional workbook evidence and propagates changed witnesses through optional reads', async () => {
  const id = factId(stableId('read-changed')), other = factId(stableId('other-attempt'));
  for (const reason of ['recipient', 'changed'] as const) {
    const error = Object.assign(new FactReadDeniedError(reason, 'denied'), { name: 'FactReadDeniedError' });
    const read = { fact: async (): Promise<never> => { throw error; } };
    const grade = readWorkbookAppealGrade(read, id, { id, rev: 1 as Revision }, 'q');
    if (reason === 'changed') await expect(grade).rejects.toBe(error);
    else await expect(grade).resolves.toBeUndefined();
    expect([isDenialReason, isFactUnavailableOrDenied, isTextbookPulseUnavailable].map(fn => fn(error)))
      .toEqual([reason === 'recipient', reason === 'recipient', reason === 'recipient']);
  }
  const changed = new FactReadDeniedError('changed', 'witness changed'), deny = (): never => { throw changed; };
  const scope = { learner: studioLearner }, plannedAt = '2026-12-11T00:00:00.000Z', deliveredAt = '2026-12-11T00:01:00.000Z';
  await withLearnerDatabase(studioLearner, async db => {
    const cutoff = await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
      for (const fid of [id, other]) await seedStudioFact(tx, tick, fid, 'activity.workbookAttempt', { submittedAt: plannedAt });
      return tick;
    }));
    await db.snapshot(scope, async tx => {
      for (const method of ['attempts', 'evidence_slice'] as const) {
        const opened = new Set<string>();
        const access = {
          maySend: (fact: { ref: { id: string } }) => (opened.add(fact.ref.id), opened.size === 1 || deny()),
          known: () => false, track() {}, turn: id, trackRetention() {}, trackNegative() {},
        };
        await expect(readLearningSdk(tx, { method, args: {} }, access, deliveredAt, cutoff)).rejects.toBe(changed);
        expect(opened).toEqual(new Set([id, other]));
      }
      await expect(priorDiscussion(tx, id, id, new Set(), deny)).rejects.toBe(changed);
    });
    const ref = { id, rev: 1 as Revision, accessEpoch: '0' as Tick };
    await expect(reopenLiftPairs({
      learner: studioLearner, cutoff, fact: deny, exposures: deny, attemptIds: deny, observeAttempt: deny,
      observePosttest: deny, forecasts: deny, forecast: deny,
    }, [{
      intervention: ref, baseline: ref, posttest: ref, deliveredAt, plannedAt, plannedBaselineItem: 'q',
      plannedPosttestItem: 'q', forecastKey: 'forecast', comparisonKey: 'comparison',
    }])).rejects.toBe(changed);
  }, { postgres: false });
});

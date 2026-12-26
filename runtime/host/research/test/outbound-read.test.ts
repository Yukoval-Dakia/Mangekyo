import { expect, it } from 'vitest';
import { factId, FactReadDeniedError, type Revision, type Tick } from '@mangekyo/kernel/host-api';
import { isDenialReason, isFactUnavailableOrDenied } from '@mangekyo/module-activity/views/validation';
import { isTextbookPulseUnavailable } from '@mangekyo/module-activity/views/textbook-pulse-evidence';
import { readWorkbookAppealGrade } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { stableId, studioLearner } from '../../core/identity.ts';
import { reopenLiftPairs } from '../playbook-lift-runner.ts';

const id = factId(stableId('read-changed'));

it.each(['recipient', 'changed'] as const)('MAN-679 optional grade and evidence predicates — %s', async reason => {
  const error = Object.assign(new FactReadDeniedError(reason, 'denied'), { name: 'FactReadDeniedError' });
  const read = { fact: async (): Promise<never> => { throw error; } };
  const grade = readWorkbookAppealGrade(read, id, { id, rev: 1 as Revision }, 'q');
  if (reason === 'changed') await expect(grade).rejects.toBe(error);
  else await expect(grade).resolves.toBeUndefined();
  for (const check of [isDenialReason, isFactUnavailableOrDenied, isTextbookPulseUnavailable]) {
    expect(check(error), check.name).toBe(reason === 'recipient');
  }
});

it('MAN-679 复核干预对照时向上传递见证变化', async () => {
  const changed = new FactReadDeniedError('changed', 'witness changed');
  const deny = (): never => { throw changed; };
  const plannedAt = '2026-12-11T00:00:00.000Z', deliveredAt = '2026-12-11T00:01:00.000Z';
  const ref = { id, rev: 1 as Revision, accessEpoch: '0' as Tick };
  await expect(reopenLiftPairs({
    learner: studioLearner, cutoff: '1' as Tick, fact: deny, exposures: deny, attemptIds: deny, observeAttempt: deny,
    observePosttest: deny, forecasts: deny, forecast: deny,
  }, [{
    intervention: ref, baseline: ref, posttest: ref, deliveredAt, plannedAt, plannedBaselineItem: 'q',
    plannedPosttestItem: 'q', forecastKey: 'forecast', comparisonKey: 'comparison',
  }])).rejects.toBe(changed);
});

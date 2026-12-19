import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { factId, stableId, type Revision } from '@mangekyo/kernel';
import { misconceptionStatus } from '../../views/misconception.ts';
import type { ModelCompetitionAttemptSample } from '../../views/model-competition-engine.ts';
import { computeModelCompetition as score } from './scoring.ts';

it('MAN-673 D338 independent recovery, repeated items, assistance and relapse', () => {
  const replay = new URL('../../../../evals/datasets/cognition-d338-replay.jsonl', import.meta.url);
  const rows = readFileSync(replay, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const signature = 'stage:execution';
  const sample = (id: string, verdict: ModelCompetitionAttemptSample['verdict']): ModelCompetitionAttemptSample => ({
    attemptId: factId(stableId(id)), attemptRev: 1 as Revision, itemId: 'q1', questionKey: id,
    verdict, submittedAt: id, independent: true, ...(verdict !== 'correct' && { signature }),
  });
  const errors = [sample('a', 'incorrect'), sample('b', 'incorrect')];
  const passes = rows.filter(r => r.kind === 'sustained_correct').map(r => sample(r.id, r.observed));
  const llr = (xs: ModelCompetitionAttemptSample[]) => score(xs).competing_models[0]!.log_likelihood_ratio;
  const high = passes.map(s => ({ ...s, timed: true }));
  expect(llr(errors)).toBeGreaterThan(llr(errors.map(s => ({ ...s, verdict: 'partial' }))));
  expect(llr([...errors, ...high])).toBeLessThan(llr([...errors, ...passes]));
  for (const noisy of [{ independent: false }, { questionKey: 'a' }, { zone: 'camouflage' as const }]) {
    expect(llr([...errors, ...passes.map(s => ({ ...s, ...noisy }))])).toEqual(llr(errors));
  }
  const low = [...errors, ...passes];
  expect(llr(low)).toBeCloseTo(2 * Math.log(10) - 6 * Math.log(2.8), 5);
  expect(misconceptionStatus(true, signature, score(low))).toBe('suppressed_low_load');
  expect(misconceptionStatus(true, signature, score([...low, sample('d', 'correct')]))).toBe('resolved');
  expect(score([...errors, ...high])).toMatchObject({ relapse_state: 'inhibited_under_load', camouflage_zone: false });
  const relapse = { ...sample('z', 'incorrect'), timed: true };
  expect(misconceptionStatus(true, signature, score([...errors, ...high, relapse]))).toBe('relapsed');
  const other = errors.map(s => ({ ...s, signature: 'stage:modeling' }));
  expect(score([...errors, ...other, ...high]).high_load_passes).toBe(0);
});

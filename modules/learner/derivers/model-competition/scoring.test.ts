import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { factId, stableId, type Revision } from '@mangekyo/kernel';
import { misconceptionStatus } from '../../views/misconception.ts';
import type { ModelCompetitionAttemptSample } from '../../views/model-competition-engine.ts';
import { computeModelCompetition as score, extractModelCompetitionSamples } from './scoring.ts';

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
  const extra = sample('d', 'correct');
  const lowOnly = score([...low, extra]);
  expect(lowOnly.competing_models[0]?.sprt_state).toBe('unsupported');
  expect(misconceptionStatus(true, signature, lowOnly)).toBe('suppressed_low_load');
  expect(misconceptionStatus(true, signature, score([...low, { ...extra, timed: true }]))).toBe('resolved');
  expect(score([...errors, ...high])).toMatchObject({ relapse_state: 'inhibited_under_load', camouflage_zone: false });
  const relapse = { ...sample('z', 'incorrect'), timed: true };
  expect(misconceptionStatus(true, signature, score([...errors, ...high, relapse]))).toBe('relapsed');
  const singlePass = score([...errors, high[0]!]);
  expect(singlePass.relapse_state).toBe('suppressed_low_load');
  const samePaper = { ...relapse, itemId: 'q0', questionKey: 'new', verdict: 'correct' as const };
  expect(score([...low, samePaper, relapse])).toEqual(score([...low, relapse]));
  const after = high.map((_, i) => ({ ...sample('zz' + i, 'correct'), timed: true }));
  const relapsed = [...low, relapse];
  expect(score([...relapsed, { ...after[0]!, timed: false }]).reason).toBe('relapsed_under_load');
  const recovered = score([...relapsed, ...after]);
  expect(recovered.reason).toBeUndefined();
  expect(recovered.relapse_state).toBe('inhibited_under_load');
  const other = errors.map(s => ({ ...s, signature: 'stage:modeling' }));
  expect(score([...errors, ...other, ...high]).high_load_passes).toBe(0);
});

it('同题两个错因共享一次题目历史，未区分模式的通过不抵消任一模式', () => {
  const signatures = ['a', 'b'].map(signature => ({ signature, label: 'label-' + signature }));
  const samples = ['one', 'two'].flatMap(key => {
    const id = factId(stableId(key));
    return extractModelCompetitionSamples(id, 1 as Revision, {
      feedback: [{ questionId: 'q', result: 'incorrect', helpLevel: 'independent' }],
    }, { id, signatureByItem: { q: [...signatures, signatures[0]!] }, questionKeys: { q: 'same' } });
  });
  const first = samples.filter(s => s.signature === 'a');
  const expected = score(first).competing_models[0]!.log_likelihood_ratio;
  const result = score([...samples, {
    attemptId: factId(stableId('pass')), attemptRev: 1 as Revision, itemId: 'new', submittedAt: 'later',
    questionKey: 'new', independent: true, verdict: 'correct', timed: true,
  }]);
  expect(result.competing_models).toEqual(signatures.map(({ signature, label }) => expect.objectContaining({
    model_id: signature, label, evidence_count: 2, log_likelihood_ratio: expected,
  })));
  expect(result.high_load_passes).toBe(0);
});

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
  const high = passes.map(s => ({ ...s, timed: true })), low = [...errors, ...passes];
  const extra = sample('d', 'correct'), lowOnly = score([...low, extra]);
  const relapse = { ...sample('z', 'incorrect'), timed: true }, relapsed = [...low, relapse];
  const samePaper = { ...relapse, itemId: 'q0', questionKey: 'new', verdict: 'correct' as const };
  const after = high.map((_, i) => ({ ...sample('zz' + i, 'correct'), timed: true }));
  const other = errors.map(s => ({ ...s, signature: 'stage:modeling' })), recovered = score([...relapsed, ...after]);
  expect(llr(low)).toBeCloseTo(2 * Math.log(10) - 6 * Math.log(2.8), 5);
  expect([
    llr(errors) > llr(errors.map(s => ({ ...s, verdict: 'partial' }))),
    llr([...errors, ...high]) < llr([...errors, ...passes]),
    ...[{ independent: false }, { questionKey: 'a' }, { zone: 'camouflage' as const }]
      .map(noisy => llr([...errors, ...passes.map(s => ({ ...s, ...noisy }))]) === llr(errors)),
    misconceptionStatus(true, signature, score(low)), lowOnly.competing_models[0]?.sprt_state,
    misconceptionStatus(true, signature, lowOnly),
    misconceptionStatus(true, signature, score([...low, { ...extra, timed: true }])),
    score([...errors, ...high]), misconceptionStatus(true, signature, score([...errors, ...high, relapse])),
    score([...errors, high[0]!]).relapse_state, score([...low, samePaper, relapse]),
    score([...relapsed, { ...after[0]!, timed: false }]).reason, recovered.reason, recovered.relapse_state,
    score([...errors, ...other, ...high]).high_load_passes,
  ]).toMatchObject([
    true, true, true, true, true, 'suppressed_low_load', 'unsupported', 'suppressed_low_load', 'resolved',
    { relapse_state: 'inhibited_under_load', camouflage_zone: false }, 'relapsed', 'suppressed_low_load',
    score(relapsed), 'relapsed_under_load', undefined, 'inhibited_under_load', 0,
  ]);
});

it('同题两个错因共享一次题目历史，未区分模式的通过不抵消任一模式', () => {
  const signatures = ['a', 'b'].map(signature => ({ signature, label: 'label-' + signature }));
  const samples = ['one', 'two'].flatMap(key => {
    const id = factId(stableId(key));
    return extractModelCompetitionSamples(id, 1 as Revision, {
      feedback: [{ questionId: 'q', result: 'incorrect', helpLevel: 'independent' }],
    }, { id, signatureByItem: { q: [...signatures, signatures[0]!] }, questionKeys: { q: 'same' } });
  });
  const expected = score(samples.filter(s => s.signature === 'a')).competing_models[0]!.log_likelihood_ratio;
  const result = score([...samples, {
    attemptId: factId(stableId('pass')), attemptRev: 1 as Revision, itemId: 'new', submittedAt: 'later',
    questionKey: 'new', independent: true, verdict: 'correct', timed: true,
  }]);
  expect([result.competing_models, result.high_load_passes]).toEqual([
    signatures.map(({ signature, label }) => expect.objectContaining({
      model_id: signature, label, evidence_count: 2, log_likelihood_ratio: expected,
    })), 0,
  ]);
});

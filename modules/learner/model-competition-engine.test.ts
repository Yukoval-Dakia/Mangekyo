import { factId, learnerId, type FactId, type Revision } from '@mangekyo/kernel';
import { describe, expect, it } from 'vitest';
import { isModelCompetitionOutput } from './model-competition.ts';
import modelCompetitionDeriver from './derivers/model-competition.ts';
import { computeModelCompetition, MODEL_COMPETITION_LN3, projectModelCompetitionView, type ModelCompetitionAttemptSample } from './model-competition-engine.ts';

const id = (n: number): FactId => factId(String(n).padStart(26, '0'));
const sample = (n: number, verdict: 'correct' | 'incorrect', extra: Partial<ModelCompetitionAttemptSample> = {}): ModelCompetitionAttemptSample => ({
  attemptId: id(n), attemptRev: 1 as Revision, itemId: 'q1', submittedAt: `2026-12-0${n}T00:00:00.000Z`, verdict, independent: true, ...extra,
});

describe('MAN-9 quiet learner/model-competition@1', () => {
  it('stays unknown on single error and opens K<=2 models only at >=2 independent same-signature errors', () => {
    const single = computeModelCompetition([sample(1, 'incorrect', { signature: 'force_maintains_motion' })]);
    expect(single.state).toBe('unknown');
    expect(single.competing_models).toEqual([]);
    expect(isModelCompetitionOutput(single)).toBe(true);

    const multi = computeModelCompetition([
      sample(1, 'incorrect', { signature: 'sig_a', signatureLabel: '亚里士多德运动观' }),
      sample(2, 'incorrect', { signature: 'sig_a' }),
      sample(3, 'incorrect', { signature: 'sig_b', signatureLabel: '惯性参考系混淆' }),
      sample(4, 'incorrect', { signature: 'sig_b' }),
      sample(5, 'incorrect', { signature: 'sig_c' }),
      sample(6, 'incorrect', { signature: 'sig_c' }),
      sample(7, 'incorrect', { signature: 'sig_a' }),
    ]);
    expect(multi.state).toBe('observed');
    expect(multi.competing_models).toHaveLength(2);
    expect(multi.competing_models[0]).toMatchObject({ model_id: 'sig_a', sprt_state: 'dominant', evidence_count: 3 });
    expect(multi.competing_models[0]!.log_likelihood_ratio).toBeCloseTo(3 * MODEL_COMPETITION_LN3, 4);
    expect(isModelCompetitionOutput(multi)).toBe(true);
  });

  it('causes 0 false extinction in camouflage zone and ignores assisted completions for inhibition passes', () => {
    const out = computeModelCompetition([
      sample(1, 'incorrect', { signature: 'force_maintains_motion' }),
      sample(2, 'incorrect', { signature: 'force_maintains_motion' }),
      sample(3, 'correct', { zone: 'camouflage' }),
      sample(4, 'correct'),
      sample(5, 'correct', { zone: 'camouflage', loadTier: 'high_load' }),
      sample(6, 'correct', { zone: 'bifurcation', loadTier: 'high_load', independent: false }),
    ]);
    expect(out.camouflage_zone).toBe(true);
    expect([out.low_load_passes, out.high_load_passes, out.relapse_state]).toEqual([0, 0, 'unknown']);
    expect(out.competing_models[0]!.sprt_state).toBe('dominant');
    expect(out.competing_models[0]!.log_likelihood_ratio).toBeCloseTo(2 * MODEL_COMPETITION_LN3, 4);
  });

  it('tracks suppressed_low_load -> relapsed_under_load (frozen-valid) -> inhibited_under_load', () => {
    const base = [
      sample(1, 'incorrect', { signature: 'force_maintains_motion' }),
      sample(2, 'incorrect', { signature: 'force_maintains_motion' }),
      sample(3, 'correct', { zone: 'bifurcation', loadTier: 'low_load' }),
    ];
    expect(projectModelCompetitionView(computeModelCompetition(base)).loadStatus).toBe('suppressed_low_load');

    const relapsed = computeModelCompetition([...base, sample(4, 'incorrect', { signature: 'force_maintains_motion', loadTier: 'high_load', isExam: true })]);
    expect(isModelCompetitionOutput(relapsed)).toBe(true);
    expect([relapsed.relapse_state, relapsed.reason, projectModelCompetitionView(relapsed).loadStatus]).toEqual(['suppressed_low_load', 'relapsed_under_load', 'relapsed_under_load']);

    const inhibited = computeModelCompetition([...base, sample(4, 'incorrect', { signature: 'force_maintains_motion', loadTier: 'high_load' }), sample(5, 'correct', { zone: 'bifurcation', loadTier: 'high_load', timed: true })]);
    expect([inhibited.relapse_state, inhibited.high_load_passes, projectModelCompetitionView(inhibited).loadStatus]).toEqual(['inhibited_under_load', 1, 'inhibited_under_load']);
  });

  it('deriver passively gathers natural attempts with zero proactive effects', async () => {
    const [a1, a2, l] = [id(11), id(12), learnerId(id(99))];
    const facts = new Map<string, unknown>([
      [a1, { ref: { learner: l, id: a1, rev: 1 }, type: 'activity.workbookAttempt', value: { submittedAt: '2026-12-01T00:00:00Z', paper: { questions: [{ id: 'q1' }] }, feedback: [{ questionId: 'q1', result: 'incorrect', errorStage: 'modeling' }] } }],
      [a2, { ref: { learner: l, id: a2, rev: 1 }, type: 'activity.workbookAttempt', value: { submittedAt: '2026-12-02T00:00:00Z', paper: { questions: [{ id: 'q1' }] }, feedback: [{ questionId: 'q1', result: 'incorrect', errorStage: 'modeling' }] } }],
    ]);
    const gathered = await modelCompetitionDeriver.gather(
      { learner: l, read: { fact: async (fid: FactId) => facts.get(fid) as never } } as never,
      { conceptId: 'c1', attemptRefs: [{ id: a1, independentByItem: { q1: true } }, { id: a2, independentByItem: { q1: true } }] },
    );
    expect(gathered.kind === 'input' ? gathered.effects : null).toEqual([]);
    if (gathered.kind === 'input') {
      const derived = await modelCompetitionDeriver.derive(gathered.data);
      expect(derived.kind === 'value' && derived.value.state === 'observed' && isModelCompetitionOutput(derived.value)).toBe(true);
    }
  });
});

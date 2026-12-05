import { describe, expect, it } from 'vitest';
import type { CognitionBeliefSummary, CognitionControlState } from '@mangekyo/module-learner/facts/retention';
import { classifyInterferencePolicy, classifyQuadrantRoute, projectControlPolicy, projectStoppingLine, rankControlProbes } from './control-policy.ts';

const cs = (over: Partial<CognitionControlState> = {}): CognitionControlState => ({
  mu: 0.6, var: 0.25, sigma2: 0.25, mu_dot: 0.05, s_long: 12, s_short: 0.4,
  r_long: 0.92, r_short: 0.95, r_mrr: 0.85, i_enc: 0.05, i_ret: 0.1,
  n_indep: 4, max_interval_days: 5, cramming_risk: false, exam_urgency: 0, ...over,
});
const belief = (kc: string, over: Partial<CognitionControlState> = {}, prob = 0.88): CognitionBeliefSummary => ({
  kc_id: kc, state: 'observed', probability: prob, control_state: cs(over),
});

describe('3-lane lexicographic controller, 4-quadrant routing, dual-phase interference & stoppingLine', () => {
  it('ranks probes lexicographically across 3 lanes (due_urgent > high_uncertainty > fire_maintenance) by -mi_per_min', () => {
    const ranked = rankControlProbes([
      { ref: 'fire-hi', concept_ids: ['c3'], mi_bits: 0.8, mi_per_min: 0.8, est_min: 1, lane: 'fire_maintenance', reason_code: 'fire-maintenance' },
      { ref: 'unc-lo', concept_ids: ['c2'], mi_bits: 0.2, mi_per_min: 0.1, est_min: 2, lane: 'high_uncertainty', reason_code: 'probe-unknown' },
      { ref: 'due-lo', concept_ids: ['c1'], mi_bits: 0.2, mi_per_min: 0.05, est_min: 4, lane: 'due_urgent', reason_code: 'due-or-exam-urgent' },
      { ref: 'due-hi', concept_ids: ['c0'], mi_bits: 0.6, mi_per_min: 0.3, est_min: 2, lane: 'due_urgent', reason_code: 'due-or-exam-urgent' },
    ]);
    expect(ranked.map(p => [p.ref, p.laneRank])).toEqual([['due-hi', 0], ['due-lo', 0], ['unc-lo', 1], ['fire-hi', 2]]);
  });

  it('routes all 4 latent-state quadrants cleanly (anti over-drilling, anti expertise-reversal, cross-modal shift, counterexample)', () => {
    expect(classifyQuadrantRoute(belief('q1', { mu: 0.9, r_long: 0.94, r_mrr: 0.85 }, 0.91))).toMatchObject({ quadrant: 'mastered_stable', action: 'silent', localScale: 'collapsed' });
    expect(classifyQuadrantRoute(belief('q2', { mu: 0.8, r_long: 0.72, r_mrr: 0.85 }, 0.75))).toMatchObject({ quadrant: 'mastered_fading', action: 'retrieval_cue', explanationDepth: 'retrieval_cue' });
    expect(classifyQuadrantRoute(belief('q3', { mu: -0.3, r_short: 0.9, r_long: 0.55, r_mrr: 0.85, cramming_risk: true }, 0.6))).toMatchObject({ quadrant: 'cramming_illusion', action: 'representation_shift', representationShift: true });
    expect(classifyQuadrantRoute(belief('q4', { mu: -0.6, r_short: 0.4, r_long: 0.5, r_mrr: 0.85 }, 0.35))).toMatchObject({ quadrant: 'fragile_unformed', action: 'micro_etude', explanationDepth: 'full_derivation' });
    expect(classifyQuadrantRoute(belief('hc', { mu: -0.4, r_long: 0.5, r_mrr: 0.85 }, 0.4), true)).toMatchObject({ action: 'counterexample' });
  });

  it('splits dual-phase interference (encoding stagger vs retrieval contrast) and computes zero-magic-number stoppingLine', () => {
    expect(classifyInterferencePolicy(cs({ i_enc: 0.35, r_long: 0.65, r_mrr: 0.85 }))).toEqual({ phase: 'encoding_stagger', interleaveMode: 'neutral' });
    expect(classifyInterferencePolicy(cs({ i_enc: 0.1, i_ret: 0.5, r_long: 0.82, r_mrr: 0.85 }))).toEqual({ phase: 'retrieval_contrast', interleaveMode: 'contrast_pair' });
    expect(projectStoppingLine({ stop_recommended: true, reason: 'all_clear', due_count: 0, high_uncertainty_count: 0, exam_urgent_count: 0 })).toMatchObject({ stopRecommended: true, fatigueEarlyStop: false, tone: 'calm' });
    expect(projectStoppingLine(
      { stop_recommended: false, reason: 'due_for_review', due_count: 2, high_uncertainty_count: 0, exam_urgent_count: 0 },
      [{ correct: false, latencyMs: 650 }, { correct: false, latencyMs: 700 }, { correct: false, latencyMs: 550 }],
    )).toMatchObject({ stopRecommended: true, fatigueEarlyStop: true, reason: 'fatigue_early_stop', tone: 'gentle' });
    const full = projectControlPolicy({
      beliefs_v2: [belief('q1'), belief('q2', { mu: 0.7, r_long: 0.68, r_mrr: 0.85 }, 0.72)],
      ranked_probes: [{ ref: 'p1', concept_ids: ['q2'], mi_bits: 0.5, mi_per_min: 0.25, est_min: 2, lane: 'due_urgent', reason_code: 'due-or-exam-urgent' }],
      stopping_signal: { stop_recommended: false, reason: 'due_for_review', due_count: 1, high_uncertainty_count: 0, exam_urgent_count: 0 },
      anomalies: [],
    });
    expect(full.lanes.due_urgent).toHaveLength(1);
    expect(full.routesByKc.get('q2')?.action).toBe('retrieval_cue');
  });
});

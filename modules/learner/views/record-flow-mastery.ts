import { arr, num, parseProbInterval, parseTickOrZero, projectInterference, rec, str, wideMasteryInterval } from './mastery.ts';
import type { RawFlowDerivation, RecordFlowMastery, RecordFlowMasteryLevel } from './record-flow.ts';
import { forecastConceptId, summarizeTeachingObservations, teachingObservations, verifiedBeliefCount, type ReopenedAttempt } from './retention.ts';

export const UNKNOWN_MASTERY: RecordFlowMastery = Object.freeze({ level: 'unknown', score: null, retrievability: null, evidenceCount: 0 });

function classifyFlowMastery(
  score: number, rNow: number, cram: boolean, interval: unknown, performance: RecordFlowMastery['observedPerformance'],
): RecordFlowMasteryLevel {
  // Keep the model estimate intact. The summary must also account for direct
  // counterevidence, including simultaneous answers whose order is unknown.
  if (score < 0.55 || rNow < 0.55 || performance?.consecutiveFailures) return 'fragile';
  if (performance && performance.recent !== 'correct') return 'developing';
  return score >= 0.80 && rNow >= 0.75 && !cram && !wideMasteryInterval(parseProbInterval(interval)) ? 'solid' : 'developing';
}

export type RankedMastery = {
  readonly mastery: RecordFlowMastery; readonly tick: bigint; readonly rank: number; readonly id: string;
  readonly inputFactIds: readonly string[];
};

export function indexCognitionDerivation(
  val: Record<string, unknown>, deriv: RawFlowDerivation, out: Map<string, RankedMastery>,
  attempts: ReadonlyMap<string, readonly ReopenedAttempt[]>,
) {
  const tick = parseTickOrZero(deriv.effectiveTick);
  const put = (kcId: string, mastery: RecordFlowMastery, rank: number) => {
    if (!kcId || kcId.startsWith('frozen-item/')) return;
    const prev = out.get(kcId);
    if (!prev || tick > prev.tick || (tick === prev.tick && (rank > prev.rank || (rank === prev.rank && deriv.id > prev.id)))) {
      out.set(kcId, { mastery, tick, rank, id: deriv.id, inputFactIds: deriv.inputFacts?.map(ref => ref.id) ?? [] });
    }
  };
  const putObs = (
    kcId: string, score: number | null, rNow: number | null, ev: number, stab: number | null,
    ctrl: Record<string, unknown>, interval: unknown,
    observedPerformance?: RecordFlowMastery['observedPerformance'],
  ) => {
    if (score === null || rNow === null || score < 0 || score > 1 || rNow < 0 || rNow > 1 || ev <= 0)
      return put(kcId, UNKNOWN_MASTERY, 0);
    const cram = ctrl.cramming_risk === true;
    put(kcId, {
      level: classifyFlowMastery(score, rNow, cram, interval, observedPerformance), score, retrievability: rNow, evidenceCount: ev,
      beliefState: 'observed', independentCount: ev, ...(stab !== null ? { stabilityDays: stab } : {}),
      ...(cram ? { crammingRisk: true } : {}),
      ...(observedPerformance && { observedPerformance }),
      ...projectInterference(ctrl),
    }, 2);
  };
  const putPrior = (kcId: string, reason: string, prior: Record<string, unknown>) => {
    const probability = num(prior.probability);
    const interval = parseProbInterval(prior.interval);
    put(kcId, {
      ...UNKNOWN_MASTERY, beliefState: 'prior_belief',
      priorBelief: { priorReason: reason || 'graph', ...(probability !== null && { probability }), ...(interval && { interval }) },
    }, 1);
  };
  const putEstimate = (est: Record<string, unknown>) => {
    const kcId = forecastConceptId(val);
    const prior = rec(est.priorBelief);
    if (str(est.kind) === 'unknown' && str(prior.priorReason)) return putPrior(kcId, str(prior.priorReason), prior);
    if (str(est.kind) !== 'probabilistic') return put(kcId, UNKNOWN_MASTERY, 0);
    const rNow = num(est.probability);
    const ctrl = rec(est.controlState);
    const performance = deriv.inputFacts && summarizeTeachingObservations(
      teachingObservations(val.input, deriv.inputFacts).filter(o => o.kcId === kcId),
    );
    const ev = performance?.independent ?? num(ctrl.n_indep)
      ?? (arr(est.evidenceRefs).length || Math.ceil(num(est.effectiveEvidence) ?? 0));
    if (!ev) return put(kcId, UNKNOWN_MASTERY, 0);
    return putObs(
      kcId, num(est.masteryProb) ?? rNow, rNow, ev, num(est.stabilityDays) ?? num(ctrl.s_long), ctrl, est.interval, performance,
    );
  };
  const method = rec(val.method);
  if (str(method.id) === 'cognition' && ['6.1', '6'].includes(str(method.version))) return putEstimate(rec(val.estimate));
  if (!['cognition@6.1', 'cognition@6'].includes(str(val.method_version))) return;
  const seenKcs = new Set<string>();
  for (const raw of arr(val.beliefs_v2)) {
    const b = rec(raw);
    const kcId = str(b.kc_id);
    seenKcs.add(kcId);
    if (b.state === 'unknown') put(kcId, UNKNOWN_MASTERY, 0);
    if (str(b.state) === 'prior_belief') putPrior(kcId, str(b.prior_reason), b);
    if (str(b.state) !== 'observed') continue;
    const [score, ctrl] = [num(b.probability), rec(b.control_state)];
    const [ev, stab] = [verifiedBeliefCount(b, kcId, deriv.inputFacts, attempts), num(b.stability_days) ?? num(ctrl.s_long)];
    putObs(kcId, score, num(b.r_now) ?? score, ev, stab, ctrl, b.interval);
  }
  for (const raw of arr(val.state_vector)) {
    const row = rec(raw);
    const kcId = str(row.concept_id);
    if (seenKcs.has(kcId)) continue;
    if (row.state === 'unknown') { put(kcId, UNKNOWN_MASTERY, 0); continue; }
    if (str(row.state) !== 'known') continue;
    const rNow = num(row.r_now);
    const ev = verifiedBeliefCount(row, kcId, deriv.inputFacts, attempts);
    const unc = rec(row.uncertainty);
    const interval = unc.kind === 'interval' ? [unc.low, unc.high] : undefined;
    putObs(kcId, num(row.mastery_prob) ?? rNow, rNow, ev, num(row.stability_days), {}, interval);
  }
}

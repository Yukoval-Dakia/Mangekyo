import { isRecord, type DerivationId, type FactId, type Outcome, type Revision, type Tick } from '@mangekyo/kernel';
import { DAY_MS as dayMs, parseTickOptional } from './mastery.ts';
import type { RetentionForecast } from './retention.ts';

export { interventionLiftType, playbookLiftSlotKey as interventionLiftKey } from './playbook.ts';
export const interventionLiftMethod = 'learner/intervention-lift@1';

const v2Verdicts = new Set(['provisional_effective', 'verified', 'anti_verified', 'demoted', 'stale_review', 'inconclusive']);

export function acceptInterventionLift(
  candidate: Outcome<unknown>, mode: 'v2' | 'history',
): { ok: true } | { ok: false; reason: string } {
  if (candidate.kind === 'unknown') return { ok: true };
  const value = isRecord(candidate.value) ? candidate.value : null;
  const summary = isRecord(value?.summary) ? value.summary : null;
  if (mode === 'history') {
    // Sealed history only requires the summary field or the original v1 shape.
    if (summary && 'verdict' in summary) return { ok: true };
    if (value && 'verdict' in value && 'pairedMean' in value && 'interval' in value) return { ok: true };
    return { ok: false, reason: '实证结论缺少判定摘要。' };
  }
  return typeof summary?.verdict === 'string' && v2Verdicts.has(summary.verdict)
    ? { ok: true }
    : { ok: false, reason: '实证结论不是 v2 判定摘要。' };
}

export type WitnessRef = { readonly id: FactId; readonly rev: Revision; readonly accessEpoch: Tick };

export function instantOf(value: string, message = '干预时刻须为规范 UTC 时间。') {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(message);
  return ms;
}

// Lane 1 — natural residue episodes. One memory_utilization(feedback='used')
// exposure followed by independent attempts against the same concepts within
// the natural 1–21 day window. y is the observed score in [0,1], p_prior the
// cognition@6.1 expected accuracy for exactly that attempt context; the
// cognitive residue r = y - p_prior removes confounding without any quiz.
export type LiftAttemptInput = {
  readonly submission: WitnessRef; readonly occurredAt: string; readonly score: number; readonly pPrior: number;
};
export type LiftExposureInput = {
  readonly exposure: WitnessRef; readonly exposedAt: string; readonly feedback: 'used' | 'negative';
  readonly coExposureCount: number; readonly resistanceCount?: number; readonly attempts: readonly LiftAttemptInput[];
};
export type LiftAttemptObservation = {
  readonly submission: WitnessRef; readonly paperId: FactId; readonly paperRev: Revision; readonly itemId: string;
  readonly submittedAt: string; readonly admittedAt: Tick; readonly result: 'correct' | 'incorrect';
  readonly score: number; readonly novelty: 'same' | 'isomorphic' | 'transfer'; readonly concepts: readonly string[];
};
export type LiftForecastRow = {
  readonly id: DerivationId; readonly key: string; readonly forecast: RetentionForecast; readonly effectiveTick?: Tick;
};

export function liftAttemptWindow(exposedMs: number, asOfMs: number, triggerConcepts: readonly string[]) {
  const from = exposedMs + dayMs;
  const through = exposedMs + 21 * dayMs;
  return {
    from: new Date(from).toISOString(),
    through: new Date(through).toISOString(),
    matches(obs: Pick<LiftAttemptObservation, 'submittedAt' | 'concepts'>) {
      const at = instantOf(obs.submittedAt, 'Lift 证据时刻无效。');
      if (at < from || at > through || at > asOfMs || !triggerConcepts.length) return false;
      return obs.concepts.some(c => triggerConcepts.includes(c));
    },
  };
}

export const isUnitScore = (score: number | null): score is number =>
  typeof score === 'number' && score >= 0 && score <= 1;

export function cognitionProbability({ method, estimate }: RetentionForecast): number | null {
  if (method.id !== 'cognition' || method.version !== '6.1' || estimate.kind !== 'probabilistic') return null;
  const p = estimate.probability;
  return isUnitScore(p) ? p : null;
}

export function selectCognitionPrior(
  rows: readonly LiftForecastRow[],
  obs: Pick<LiftAttemptObservation, 'paperId' | 'paperRev' | 'itemId' | 'submittedAt' | 'admittedAt'>,
  triggerConcepts: readonly string[],
): LiftForecastRow | null {
  const submittedMs = instantOf(obs.submittedAt, 'Lift 证据时刻无效。');
  const admittedAt = BigInt(obs.admittedAt);
  const eligible = rows.flatMap(row => {
    const { target, window, observedThrough } = row.forecast.input;
    const requestedMs = Date.parse(window.requestedAt);
    if (cognitionProbability(row.forecast) === null || target.condition !== 'same-item') return [];
    if (target.paper.id !== obs.paperId || target.paper.rev !== obs.paperRev || target.itemId !== obs.itemId) return [];
    if (!Number.isFinite(requestedMs) || requestedMs > submittedMs) return [];
    const tick = parseTickOptional(observedThrough);
    if (tick === null || tick >= admittedAt) return [];
    if (target.dimensions?.kcId !== undefined && !triggerConcepts.includes(target.dimensions.kcId)) return [];
    return [{ row, requestedMs, tick }];
  });
  eligible.sort((a, b) => b.requestedMs - a.requestedMs
    || (a.tick > b.tick ? -1 : a.tick < b.tick ? 1 : 0)
    || a.row.key.localeCompare(b.row.key) || a.row.id.localeCompare(b.row.id));
  return eligible[0]?.row ?? null;
}

// Lane 2 — explicit prospectively frozen tasks. Unchanged acceptance contract:
// independent pairs closing inside 3–14 days after delivery, >= 8 eligible
// independent pairs, missing bounds counted pessimistically. Pairs may share
// the evidence floor with residues but never replace it.
export const isTransferNovelty = (value: unknown): value is 'isomorphic' | 'transfer' =>
  value === 'isomorphic' || value === 'transfer';
export const inLiftPosttestWindow = (start: number, at: number) => at >= start + 3 * dayMs && at <= start + 14 * dayMs;

export type ExplicitPairInput = {
  readonly intervention: WitnessRef;
  readonly deliveredAt: string;
  readonly baseline: {
    readonly submission: WitnessRef; readonly occurredAt: string; readonly score: number | null; readonly independent: boolean;
  } | null;
  readonly posttest: {
    readonly submission: WitnessRef; readonly occurredAt: string; readonly score: number | null;
    readonly independent: boolean; readonly novelty: 'same' | 'isomorphic' | 'transfer';
  } | null;
};

export type InterventionLiftV2Input = {
  readonly playbookId: FactId; readonly version: number; readonly strategyId: string;
  readonly polarity: 'effective' | 'anti_pattern'; readonly asOf: string;
  readonly episodes: readonly LiftExposureInput[]; readonly pairs: readonly ExplicitPairInput[];
};

// V1 compatibility retains the original explicit-pair measurement.

export type LiftIdentity = { playbookId: FactId; version: number; strategyId: string };
export type VerificationRef = WitnessRef;
export type LiftAssessment = {
  submission: VerificationRef; item: string; occurredAt: string; comparisonKey: string;
  novelty: 'same' | 'isomorphic' | 'transfer' | 'unknown';
  independence: 'independent' | 'assisted' | 'unknown'; score: number | null;
};
export type InterventionPair = LiftIdentity & {
  intervention: VerificationRef; deliveredAt: string; plannedBaselineItem: string; plannedPosttestItem: string;
  comparisonKey: string; baseline: LiftAssessment | null; posttest: LiftAssessment | null;
};
export type LiftInput = LiftIdentity & { asOf: string; interventions: readonly InterventionPair[] };
export type InterventionLift = LiftIdentity & {
  verdict: 'positive' | 'negative' | 'inconclusive'; pairedMean: number; interval: [number, number];
  eligible: number; unresolved: number; pending: number; verificationRefs: VerificationRef[];
};

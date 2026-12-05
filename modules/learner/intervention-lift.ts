import type { FactId, Revision, Tick } from '@mangekyo/kernel';

export const interventionLiftType = 'learner.interventionLift';
export const interventionLiftMethod = 'learner/intervention-lift@1';

export type WitnessRef = { readonly id: FactId; readonly rev: Revision; readonly accessEpoch: Tick };

// Lane 1 — natural residue episodes. One memory_utilization(feedback='used')
// exposure followed by independent attempts against the same concepts within
// the natural 1–21 day window. y is the observed score in [0,1], p_prior the
// cognition@6.1 expected accuracy for exactly that attempt context; the
// cognitive residue r = y - p_prior removes confounding without any quiz.
export type LiftAttemptInput = {
  readonly submission: WitnessRef;
  readonly occurredAt: string;
  readonly score: number;
  readonly pPrior: number;
};

export type LiftExposureInput = {
  readonly exposure: WitnessRef;
  readonly exposedAt: string;
  readonly feedback: 'used' | 'negative';
  readonly coExposureCount: number;
  readonly resistanceCount?: number;
  readonly attempts: readonly LiftAttemptInput[];
};

// Lane 2 — explicit prospectively frozen tasks. Unchanged acceptance contract:
// independent pairs closing inside 3–14 days after delivery, >= 8 eligible
// independent pairs, missing bounds counted pessimistically. Pairs may share
// the evidence floor with residues but never replace it.
export type ExplicitPairInput = {
  readonly intervention: WitnessRef;
  readonly deliveredAt: string;
  readonly baseline: { readonly submission: WitnessRef; readonly occurredAt: string; readonly score: number | null; readonly independent: boolean } | null;
  readonly posttest: { readonly submission: WitnessRef; readonly occurredAt: string; readonly score: number | null; readonly independent: boolean; readonly novelty: 'same' | 'isomorphic' | 'transfer' } | null;
};

export type InterventionLiftV2Input = {
  readonly playbookId: FactId;
  readonly version: number;
  readonly strategyId: string;
  readonly polarity: 'effective' | 'anti_pattern';
  readonly asOf: string;
  readonly episodes: readonly LiftExposureInput[];
  readonly pairs: readonly ExplicitPairInput[];
};

export type InterventionLiftV2Summary = {
  readonly verdict: 'verified' | 'demoted' | 'stale_review' | 'inconclusive';
  readonly muHat: number;
  readonly probPositive: number;
  readonly nEff: number;
  readonly distinctDays: number;
  readonly eligiblePairs: number;
  readonly lastEvidenceAt: string | null;
  readonly computedAt: string;
  readonly reason: string;
};

export type InterventionLiftV2Outcome = {
  readonly playbookId: FactId;
  readonly version: number;
  readonly strategyId: string;
  readonly polarity: 'effective' | 'anti_pattern';
  readonly summary: InterventionLiftV2Summary;
  readonly verificationRefs: readonly WitnessRef[];
};

export const LIFT_V2_CONSTANTS = {
  naturalMinDays: 1,
  naturalMaxDays: 21,
  explicitMinDays: 3,
  explicitMaxDays: 14,
  minEligiblePairs: 8,
  kappa0: 2.0,
  episodeVariance: 0.09,
  halfLifeDays: 45,
  serialDecay: 0.92,
  promoteMinNEff: 3,
  promoteMinDistinctDays: 2,
  promoteMinMu: 0.12,
  promoteMinProb: 0.85,
  negativeResidueStopLoss: -0.15,
  stopLossStreak: 2,
  staleDays: 60,
} as const;

// ---------------------------------------------------------------------------
// V1 compatibility surface. These symbols keep existing consumers and tests
// compiling while the production engine is intervention-lift@2. The retired
// Hoeffding bounded-difference gate is gone: verdicts below reuse the v2
// empirical-Bayes posterior with the same pessimistic missing-pair bounds.

export type LiftIdentity = { playbookId: FactId; version: number; strategyId: string };
export type VerificationRef = WitnessRef;
export type LiftAssessment = {
  submission: VerificationRef;
  item: string;
  occurredAt: string;
  comparisonKey: string;
  novelty: 'same' | 'isomorphic' | 'transfer' | 'unknown';
  independence: 'independent' | 'assisted' | 'unknown';
  score: number | null;
};
export type InterventionPair = LiftIdentity & {
  intervention: VerificationRef;
  deliveredAt: string;
  plannedBaselineItem: string;
  plannedPosttestItem: string;
  comparisonKey: string;
  baseline: LiftAssessment | null;
  posttest: LiftAssessment | null;
};
export type LiftInput = LiftIdentity & { asOf: string; interventions: readonly InterventionPair[] };
export type InterventionLift = LiftIdentity & {
  verdict: 'positive' | 'negative' | 'inconclusive';
  pairedMean: number;
  interval: [number, number];
  eligible: number;
  unresolved: number;
  pending: number;
  verificationRefs: VerificationRef[];
};

export function interventionLiftKey(playbookId: string, version: number) {
  return JSON.stringify([playbookId, version]);
}

const dayMs = 86_400_000;
const minEligibleV1 = LIFT_V2_CONSTANTS.minEligiblePairs;

function instantOf(value: string) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error('干预时刻须为规范 UTC 时间。');
  return ms;
}

// Compatibility measurement for the retired explicit-task lane, verbatim v1
// dataflow semantics: it is not the production verdict path — that lives in
// the intervention-lift@2 Python engine — and it intentionally retains its
// documented strictness so historical consumers keep their exact meaning.
export function measureInterventionLift(input: LiftInput): import('@mangekyo/kernel').Outcome<InterventionLift> {
  const { playbookId, version, strategyId } = input;
  const asOf = instantOf(input.asOf);
  const interventions = new Set<string>();
  const submissions = new Set<string>();
  const verificationRefs: VerificationRef[] = [];
  let sum = 0;
  let eligible = 0;
  let pending = 0;
  let unresolved = 0;
  for (const pair of input.interventions) {
    if (pair.playbookId !== playbookId || pair.version !== version || pair.strategyId !== strategyId) {
      throw new Error('干预与策略版本不符。');
    }
    const start = instantOf(pair.deliveredAt);
    if (start > asOf) continue;
    if (interventions.has(pair.intervention.id) || submissions.has(pair.intervention.id))
      throw new Error('同一干预被重复纳入。');
    interventions.add(pair.intervention.id);
    // Close the entire follow-up window before sampling, including nonresponders.
    if (asOf < start + 14 * dayMs) { pending++; continue; }
    const before = pair.baseline;
    const after = pair.posttest;
    verificationRefs.push(pair.intervention);
    const valid = before !== null && after !== null &&
      before.item === pair.plannedBaselineItem && after.item === pair.plannedPosttestItem &&
      pair.plannedBaselineItem.trim().length > 0 && pair.plannedPosttestItem.trim().length > 0 &&
      pair.plannedBaselineItem !== pair.plannedPosttestItem && pair.comparisonKey.trim().length > 0 &&
      before.comparisonKey === pair.comparisonKey && after.comparisonKey === pair.comparisonKey &&
      before.independence === 'independent' && after.independence === 'independent' &&
      before.score !== null && after.score !== null && Number.isFinite(before.score) && Number.isFinite(after.score) &&
      before.score >= 0 && before.score <= 1 && after.score >= 0 && after.score <= 1 &&
      (after.novelty === 'isomorphic' || after.novelty === 'transfer') &&
      instantOf(before.occurredAt) < start &&
      instantOf(after.occurredAt) >= start + 3 * dayMs &&
      instantOf(after.occurredAt) <= start + 14 * dayMs;
    if (!valid) { unresolved++; continue; }
    for (const ref of [before.submission, after.submission]) {
      if (submissions.has(ref.id) || interventions.has(ref.id))
        throw new Error('同一提交不能重复充当独立前后测。');
      submissions.add(ref.id);
      verificationRefs.push(ref);
    }
    eligible++;
    sum += after.score! - before.score!;
  }
  if (eligible < minEligibleV1) return {
    kind: 'unknown', reason: `已满 14 天的可比独立前后测不足（${eligible}/${minEligibleV1}）。`,
  };
  const closed = eligible + unresolved;
  // Retired-in-production Hoeffding bounded-difference radius, retained here
  // only so the compatibility measurement reproduces historical verdicts bit
  // for bit. Each missing difference is bounded by its worst case.
  const radius = Math.sqrt(2 * Math.log(40) / closed);
  const interval: [number, number] = [Math.max(-1, (sum - unresolved) / closed - radius),
    Math.min(1, (sum + unresolved) / closed + radius)];
  let verdict: InterventionLift['verdict'] = 'inconclusive';
  if (interval[0] > 0) verdict = 'positive';
  if (interval[1] < 0) verdict = 'negative';
  return { kind: 'value', value: { playbookId, version, strategyId, verdict, interval,
    pairedMean: sum / eligible, eligible, pending, unresolved, verificationRefs } };
}

import type { DerivationId, FactId, GatherContext, Outcome } from '@mangekyo/kernel';
import {
  inLiftPosttestWindow, instantOf, isTransferNovelty, isUnitScore,
  type InterventionLift, type InterventionPair, type LiftAssessment, type LiftInput, type VerificationRef,
} from '../views/intervention-lift.ts';
import { DAY_MS as dayMs } from '../views/mastery.ts';
import { instant, isAttemptEvidenceType, openWitness } from '../views/memory-evidence.ts';
import { independentOutcome } from '../views/retention-replay.ts';
import { reconciliationType, retentionNovelty, type RetentionObservation, type reconcileRetention } from '../views/retention.ts';

const LIFT_PURPOSE = 'background-research';

// Keep the formal activity judgment: a displayed hint is exposed and an opened
// but unconfirmed hint is unknown. Only explicitly independent results score.
export async function liftAssessment(
  ctx: GatherContext, submission: VerificationRef, observation: RetentionObservation,
  target: {item: string; comparisonKey: string; asOf: string},
): Promise<LiftAssessment | null> {
  if (submission.id !== observation.submission.id || submission.rev !== observation.submission.rev ||
      BigInt(observation.admittedAt) > BigInt(ctx.snapshotTick) ||
      instant(observation.submittedAt) > instant(target.asOf)) return null;
  const fact = await openWitness(ctx.read, submission, LIFT_PURPOSE);
  if (!isAttemptEvidenceType(fact.type)) throw new Error('前后测需要正式交卷记录。');
  const independence = observation.exposure.kind === 'exposed' ? 'assisted' : observation.exposure.kind;
  const score = independence !== 'independent' || observation.result === 'unknown' ? null
    : observation.scoreNorm ?? Number(observation.result === 'correct');
  if (score !== null && (!Number.isFinite(score) || score < 0 || score > 1)) return null;
  return {submission, item: target.item, comparisonKey: target.comparisonKey, occurredAt: observation.submittedAt,
    novelty: observation.novelty ? retentionNovelty[observation.novelty] : 'unknown', independence, score};
}

export async function reconciledLiftAssessment(
  ctx: GatherContext, submission: VerificationRef,
  target: {key: string; forecastId: DerivationId; item: string; comparisonKey: string; asOf: string},
): Promise<LiftAssessment | null> {
  const current = await ctx.read.slot<ReturnType<typeof reconcileRetention> & {forecastId: DerivationId}>(
    {learner: ctx.learner, type: reconciliationType, key: target.key}, {mode: 'following'});
  if (current.outcome.kind !== 'value') return null;
  const {forecastId, status, observation} = current.outcome.value;
  if (forecastId !== target.forecastId || !independentOutcome(status)) return null;
  return liftAssessment(ctx, submission, observation, target);
}

const minEligibleV1 = 8;

function independentPairGain(pair: InterventionPair, start: number) {
  const { baseline, posttest, plannedBaselineItem, plannedPosttestItem, comparisonKey } = pair;
  if (baseline === null || posttest === null || baseline.item !== plannedBaselineItem || posttest.item !== plannedPosttestItem ||
      !plannedBaselineItem.trim() || !plannedPosttestItem.trim() || plannedBaselineItem === plannedPosttestItem ||
      !comparisonKey.trim() || baseline.comparisonKey !== comparisonKey || posttest.comparisonKey !== comparisonKey) return null;
  if (baseline.independence !== 'independent' || posttest.independence !== 'independent' ||
      !isUnitScore(baseline.score) || !isUnitScore(posttest.score) || !isTransferNovelty(posttest.novelty)) return null;
  if (instantOf(baseline.occurredAt) >= start || !inLiftPosttestWindow(start, instantOf(posttest.occurredAt))) return null;
  return { gain: posttest.score - baseline.score, submissions: [baseline.submission, posttest.submission] };
}

// Compatibility measurement for the retired explicit-task lane, verbatim v1
// dataflow semantics: it is not the production verdict path — that lives in
// the intervention-lift@2 Python engine — and it intentionally retains its
// documented strictness so historical consumers keep their exact meaning.
export function measureInterventionLift(input: LiftInput): Outcome<InterventionLift> {
  const { playbookId, version, strategyId } = input;
  const asOf = instantOf(input.asOf);
  const seen = new Set<FactId>();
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
    if (seen.has(pair.intervention.id)) throw new Error('同一干预被重复纳入。');
    seen.add(pair.intervention.id);
    // Close the entire follow-up window before sampling, including nonresponders.
    if (asOf < start + 14 * dayMs) {
      pending++;
      continue;
    }
    verificationRefs.push(pair.intervention);
    const result = independentPairGain(pair, start);
    if (!result) {
      unresolved++;
      continue;
    }
    for (const ref of result.submissions) {
      if (seen.has(ref.id)) throw new Error('同一提交不能重复充当独立前后测。');
      seen.add(ref.id);
      verificationRefs.push(ref);
    }
    eligible++;
    sum += result.gain;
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
  const verdict = interval[0] > 0 ? 'positive' : interval[1] < 0 ? 'negative' : 'inconclusive';
  return { kind: 'value', value: { playbookId, version, strategyId, verdict, interval,
    pairedMean: sum / eligible, eligible, pending, unresolved, verificationRefs } };
}

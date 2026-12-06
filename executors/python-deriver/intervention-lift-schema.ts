import {
  hasExactKeys, hasKeys, isBoundedNumber, isCanonicalMsTimestamp, isNonEmptyString,
  isSafeInt, isUlid, isVerificationRef, type VerificationRef,
} from './schema-helpers.ts';

const identityKeys = ['playbookId', 'version', 'strategyId'] as const;
const planKeys = ['plannedBaselineItem', 'plannedPosttestItem', 'comparisonKey'] as const;
const NOVELTIES = new Set(['same', 'isomorphic', 'transfer', 'unknown']);
const INDEPENDENCE = new Set(['independent', 'assisted', 'unknown']);
const LIFT2_NOVELTIES = new Set(['same', 'isomorphic', 'transfer']);
const minEligible = 8;
const day = 86_400_000;

type Assessment = {
  submission: VerificationRef; item: string; comparisonKey: string; occurredAt: string;
  novelty: unknown; independence: unknown; score: number | null;
};
type Identity = { playbookId: string; version: number; strategyId: string };
type Pair = {
  deliveredAt: string; intervention: VerificationRef; baseline: Assessment | null; posttest: Assessment | null;
  plannedBaselineItem: string; plannedPosttestItem: string; comparisonKey: string;
};
type WireInput = Identity & { asOf: string; interventions: readonly Pair[] };
type WireOutcome = { kind: 'unknown'; reason: string } | { kind: 'value'; value: Record<string, unknown> };

function isAssessment(value: unknown): value is Assessment | null {
  return value === null || (
    hasExactKeys(value, ['item', 'comparisonKey', 'submission', 'occurredAt', 'novelty', 'independence', 'score'])
    && isVerificationRef(value.submission) && isCanonicalMsTimestamp(value.occurredAt)
    && typeof value.item === 'string' && typeof value.comparisonKey === 'string'
    && typeof value.novelty === 'string' && NOVELTIES.has(value.novelty)
    && typeof value.independence === 'string' && INDEPENDENCE.has(value.independence)
    && (value.score === null || isBoundedNumber(value.score, 0, 1))
  );
}

export function isInterventionLiftInput(value: unknown): value is WireInput {
  return hasExactKeys(value, [...identityKeys, 'asOf', 'interventions'])
    && isUlid(value.playbookId) && isSafeInt(value.version, 1)
    && isNonEmptyString(value.strategyId) && isCanonicalMsTimestamp(value.asOf)
    && Array.isArray(value.interventions) && [...value.interventions].every(pair =>
      hasExactKeys(pair, [...identityKeys, ...planKeys, 'intervention', 'deliveredAt', 'baseline', 'posttest'])
      && pair.playbookId === value.playbookId && pair.strategyId === value.strategyId && pair.version === value.version
      && planKeys.every(key => typeof pair[key] === 'string') && isCanonicalMsTimestamp(pair.deliveredAt)
      && isVerificationRef(pair.intervention) && isAssessment(pair.baseline) && isAssessment(pair.posttest));
}

export function isInterventionLiftOutcome(value: unknown, input: WireInput): value is WireOutcome {
  const asOf = Date.parse(input.asOf);
  const seen = new Set<string>();
  const refs: VerificationRef[] = [];
  let sum = 0;
  let eligible = 0;
  let pending = 0;
  let unresolved = 0;
  for (const pair of input.interventions) {
    const start = Date.parse(pair.deliveredAt);
    if (start > asOf) continue;
    if (seen.has(pair.intervention.id)) return false;
    seen.add(pair.intervention.id);
    if (asOf < start + 14 * day) { pending += 1; continue; }
    refs.push(pair.intervention);
    const { baseline, posttest, plannedBaselineItem, plannedPosttestItem, comparisonKey } = pair;
    if (!baseline || !posttest || !plannedBaselineItem.trim() || !plannedPosttestItem.trim() || !comparisonKey.trim()
      || plannedBaselineItem === plannedPosttestItem || baseline.item !== plannedBaselineItem
      || posttest.item !== plannedPosttestItem || baseline.comparisonKey !== comparisonKey || posttest.comparisonKey !== comparisonKey
      || baseline.independence !== 'independent' || posttest.independence !== 'independent'
      || baseline.score === null || posttest.score === null
      || (posttest.novelty !== 'isomorphic' && posttest.novelty !== 'transfer')
      || Date.parse(baseline.occurredAt) >= start || Date.parse(posttest.occurredAt) < start + 3 * day
      || Date.parse(posttest.occurredAt) > start + 14 * day) {
      unresolved += 1;
      continue;
    }
    for (const ref of [baseline.submission, posttest.submission]) {
      if (seen.has(ref.id)) return false;
      seen.add(ref.id);
      refs.push(ref);
    }
    eligible += 1;
    sum += posttest.score - baseline.score;
  }
  if (eligible < minEligible) {
    return hasExactKeys(value, ['kind', 'reason']) && value.kind === 'unknown'
      && value.reason === `已满 14 天的可比独立前后测不足（${eligible}/${minEligible}）。`;
  }
  if (!hasExactKeys(value, ['kind', 'value']) || value.kind !== 'value') return false;
  const result = value.value;
  if (!hasExactKeys(result, [...identityKeys, 'verdict', 'interval', 'pairedMean', 'eligible', 'pending', 'unresolved', 'verificationRefs'])
    || result.playbookId !== input.playbookId || result.version !== input.version || result.strategyId !== input.strategyId
    || result.eligible !== eligible || result.pending !== pending || result.unresolved !== unresolved
    || result.pairedMean !== sum / eligible || !Array.isArray(result.interval) || result.interval.length !== 2
    || !Array.isArray(result.verificationRefs) || result.verificationRefs.length !== refs.length) return false;
  const closed = eligible + unresolved;
  const radius = Math.sqrt(2 * Math.log(40) / closed);
  const low = Math.max(-1, (sum - unresolved) / closed - radius);
  const high = Math.min(1, (sum + unresolved) / closed + radius);
  const [sentLow, sentHigh] = result.interval;
  const verdict = (lo: number, hi: number) => lo > 0 ? 'positive' : hi < 0 ? 'negative' : 'inconclusive';
  // libm and V8 may round log/sqrt by an ulp. Never tolerate a change of verdict.
  if (!isBoundedNumber(sentLow, -1, 1) || !isBoundedNumber(sentHigh, sentLow, 1)
    || Math.abs(sentLow - low) > Number.EPSILON || Math.abs(sentHigh - high) > Number.EPSILON
    || result.verdict !== verdict(low, high) || result.verdict !== verdict(sentLow, sentHigh)) return false;
  return [...result.verificationRefs].every((sent, index) => {
    const ref = refs[index];
    return ref !== undefined && isVerificationRef(sent) && sent.id === ref.id && sent.rev === ref.rev && sent.accessEpoch === ref.accessEpoch;
  });
}

type Lift2Attempt = { submission: VerificationRef; occurredAt: string; score: number; pPrior: number };
type Lift2Episode = {
  exposure: VerificationRef; exposedAt: string; feedback: 'used' | 'negative';
  coExposureCount: number; resistanceCount?: number; attempts: readonly Lift2Attempt[];
};
type Lift2Arm = { submission: VerificationRef; occurredAt: string; score: number | null; independent: boolean; novelty?: string };
type Lift2Pair = { intervention: VerificationRef; deliveredAt: string; baseline: Lift2Arm | null; posttest: Lift2Arm | null };
type Lift2Input = Identity & {
  polarity: 'effective' | 'anti_pattern'; asOf: string;
  episodes: readonly Lift2Episode[]; pairs: readonly Lift2Pair[];
};

function isArm(value: unknown, requireNovelty: boolean): value is Lift2Arm | null {
  if (value === null) return true;
  const required = requireNovelty
    ? ['submission', 'occurredAt', 'score', 'independent', 'novelty']
    : ['submission', 'occurredAt', 'score', 'independent'];
  if (!hasKeys(value, required, requireNovelty ? [] : ['novelty'])) return false;
  return isVerificationRef(value.submission) && isCanonicalMsTimestamp(value.occurredAt)
    && typeof value.independent === 'boolean' && (value.score === null || isBoundedNumber(value.score, 0, 1))
    && (value.novelty === undefined || (typeof value.novelty === 'string' && LIFT2_NOVELTIES.has(value.novelty)));
}

function isAttempt(value: unknown): value is Lift2Attempt {
  return hasExactKeys(value, ['submission', 'occurredAt', 'score', 'pPrior'])
    && isVerificationRef(value.submission) && isCanonicalMsTimestamp(value.occurredAt)
    && isBoundedNumber(value.score, 0, 1) && isBoundedNumber(value.pPrior, 0, 1);
}

function isEpisode(value: unknown): value is Lift2Episode {
  if (!hasKeys(value, ['exposure', 'exposedAt', 'feedback', 'coExposureCount', 'attempts'], ['resistanceCount'])) return false;
  return isVerificationRef(value.exposure) && isCanonicalMsTimestamp(value.exposedAt)
    && (value.feedback === 'used' || value.feedback === 'negative')
    && isSafeInt(value.coExposureCount, 1, 16)
    && (!Object.hasOwn(value, 'resistanceCount') || isSafeInt(value.resistanceCount, 0, 64))
    && Array.isArray(value.attempts) && value.attempts.length <= 64 && value.attempts.every(isAttempt);
}

function isLift2Pair(value: unknown): value is Lift2Pair {
  return hasExactKeys(value, ['intervention', 'deliveredAt', 'baseline', 'posttest'])
    && isVerificationRef(value.intervention) && isCanonicalMsTimestamp(value.deliveredAt)
    && isArm(value.baseline, false) && isArm(value.posttest, true);
}

export function isInterventionLiftV2Input(value: unknown): value is Lift2Input {
  return hasExactKeys(value, [...identityKeys, 'polarity', 'asOf', 'episodes', 'pairs'])
    && isUlid(value.playbookId) && isSafeInt(value.version, 1) && isNonEmptyString(value.strategyId)
    && (value.polarity === 'effective' || value.polarity === 'anti_pattern') && isCanonicalMsTimestamp(value.asOf)
    && Array.isArray(value.episodes) && value.episodes.length <= 512 && value.episodes.every(isEpisode)
    && Array.isArray(value.pairs) && value.pairs.length <= 512 && value.pairs.every(isLift2Pair);
}

export function isInterventionLiftV2Outcome(value: unknown, input: Lift2Input): value is { kind: 'value'; value: Record<string, unknown> } {
  if (!hasExactKeys(value, ['kind', 'value']) || value.kind !== 'value') return false;
  const result = value.value;
  if (!hasExactKeys(result, [...identityKeys, 'polarity', 'summary', 'verificationRefs'])) return false;
  if (result.playbookId !== input.playbookId || result.version !== input.version
    || result.strategyId !== input.strategyId || result.polarity !== input.polarity) return false;
  const summary = result.summary;
  if (!hasExactKeys(summary, ['verdict', 'muHat', 'probPositive', 'nEff', 'distinctDays', 'eligiblePairs', 'lastEvidenceAt', 'computedAt', 'reason'])) {
    return false;
  }
  const confirmed = input.polarity === 'anti_pattern' ? 'anti_verified' : 'verified';
  if (![confirmed, 'demoted', 'stale_review', 'inconclusive'].includes(summary.verdict as string)
    || summary.computedAt !== input.asOf || typeof summary.reason !== 'string'
    || !isBoundedNumber(summary.muHat, -1, 1) || !isBoundedNumber(summary.probPositive, 0, 1)
    || !isBoundedNumber(summary.nEff, 0, 512) || !isSafeInt(summary.distinctDays, 0)
    || !isSafeInt(summary.eligiblePairs, 0, input.pairs.length)
    || (summary.lastEvidenceAt !== null && (!isCanonicalMsTimestamp(summary.lastEvidenceAt) || summary.lastEvidenceAt > input.asOf))) {
    return false;
  }

  // Check the evidence envelope. Statistics and verdict selection belong to Python.
  const refKey = ({ id, rev, accessEpoch }: VerificationRef) => JSON.stringify([id, rev, accessEpoch]);
  const expected = new Map<string, number>();
  const add = (ref: VerificationRef) => expected.set(refKey(ref), (expected.get(refKey(ref)) ?? 0) + 1);
  const asOf = Date.parse(input.asOf);
  for (const ep of input.episodes) {
    const start = Date.parse(ep.exposedAt);
    if (start > asOf) continue;
    add(ep.exposure);
    for (const att of ep.attempts) {
      const at = Date.parse(att.occurredAt);
      if (at <= asOf && at - start >= day && at - start <= 21 * day) add(att.submission);
    }
  }
  for (const { intervention, deliveredAt, baseline, posttest } of input.pairs) {
    const start = Date.parse(deliveredAt);
    if (start > asOf) continue;
    add(intervention);
    if (asOf - start < 14 * day || !baseline?.independent || !posttest?.independent
      || baseline.score === null || posttest.score === null || Date.parse(baseline.occurredAt) >= start
      || !['isomorphic', 'transfer'].includes(posttest.novelty ?? '')) continue;
    const gap = Date.parse(posttest.occurredAt) - start;
    if (gap >= 3 * day && gap <= 14 * day) { add(baseline.submission); add(posttest.submission); }
  }
  if (!Array.isArray(result.verificationRefs)) return false;
  for (const ref of result.verificationRefs) {
    if (!isVerificationRef(ref)) return false;
    const id = refKey(ref);
    const count = expected.get(id);
    if (!count) return false;
    if (count === 1) expected.delete(id);
    else expected.set(id, count - 1);
  }
  return expected.size === 0;
}

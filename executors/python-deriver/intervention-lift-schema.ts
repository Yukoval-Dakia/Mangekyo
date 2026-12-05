const identityKeys = ['playbookId', 'version', 'strategyId'];
const planKeys = ['plannedBaselineItem', 'plannedPosttestItem', 'comparisonKey'];
const minEligible = 8;
const day = 86_400_000;

function row(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.exec(value)?.[0] === value;
}

function integer(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

function bounded(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && value >= min && value <= max;
}

function timestamp(value: unknown): value is string {
  if (!matches(value, /^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/)) return false;
  const at = new Date(value);
  return Number.isFinite(at.getTime()) && at.toISOString() === value;
}

type VerificationRef = {id: string; rev: number; accessEpoch: string};
function witness(value: unknown): value is VerificationRef {
  return row(value, ['id', 'rev', 'accessEpoch']) && matches(value.id, /^[0-9A-HJKMNP-TV-Z]{26}$/) &&
    integer(value.rev, 1) && matches(value.accessEpoch, /^(0|[1-9][0-9]*)$/);
}

type Assessment = {submission: VerificationRef; item: string; comparisonKey: string; occurredAt: string;
  novelty: unknown; independence: unknown; score: number | null};
function assessment(value: unknown): value is Assessment | null {
  return value === null || (row(value, ['item', 'comparisonKey', 'submission', 'occurredAt', 'novelty', 'independence', 'score']) &&
    witness(value.submission) && timestamp(value.occurredAt) &&
    typeof value.item === 'string' && typeof value.comparisonKey === 'string' &&
    ['same', 'isomorphic', 'transfer', 'unknown'].includes(value.novelty as string) &&
    ['independent', 'assisted', 'unknown'].includes(value.independence as string) &&
    (value.score === null || bounded(value.score, 0, 1)));
}

type Identity = {playbookId: string; version: number; strategyId: string};
type Pair = {deliveredAt: string; intervention: VerificationRef; baseline: Assessment | null; posttest: Assessment | null;
  plannedBaselineItem: string; plannedPosttestItem: string; comparisonKey: string};
type WireInput = Identity & {asOf: string; interventions: readonly Pair[]};
export function isInterventionLiftInput(value: unknown): value is WireInput {
  return row(value, [...identityKeys, 'asOf', 'interventions']) &&
    matches(value.playbookId, /^[0-9A-HJKMNP-TV-Z]{26}$/) && integer(value.version, 1) &&
    typeof value.strategyId === 'string' && value.strategyId.trim().length > 0 && timestamp(value.asOf) &&
    Array.isArray(value.interventions) && [...value.interventions].every(pair =>
      row(pair, [...identityKeys, ...planKeys, 'intervention', 'deliveredAt', 'baseline', 'posttest']) &&
      pair.playbookId === value.playbookId && pair.strategyId === value.strategyId && pair.version === value.version &&
      planKeys.every(key => typeof pair[key] === 'string') && timestamp(pair.deliveredAt) &&
      witness(pair.intervention) && assessment(pair.baseline) && assessment(pair.posttest));
}

type WireOutcome = {kind: 'unknown'; reason: string} | {kind: 'value'; value: Record<string, unknown>};
export function isInterventionLiftOutcome(value: unknown, input: WireInput): value is WireOutcome {
  const asOf = Date.parse(input.asOf);
  const seen = new Set<string>();
  const refs: VerificationRef[] = [];
  let sum = 0, eligible = 0, pending = 0, unresolved = 0;
  for (const pair of input.interventions) {
    const start = Date.parse(pair.deliveredAt);
    if (start > asOf) continue;
    if (seen.has(pair.intervention.id)) return false;
    seen.add(pair.intervention.id);
    if (asOf < start + 14 * day) { pending++; continue; }
    refs.push(pair.intervention);
    const {baseline, posttest, plannedBaselineItem, plannedPosttestItem, comparisonKey} = pair;
    if (!baseline || !posttest || !plannedBaselineItem.trim() || !plannedPosttestItem.trim() || !comparisonKey.trim() ||
        plannedBaselineItem === plannedPosttestItem || baseline.item !== plannedBaselineItem ||
        posttest.item !== plannedPosttestItem || baseline.comparisonKey !== comparisonKey || posttest.comparisonKey !== comparisonKey ||
        baseline.independence !== 'independent' || posttest.independence !== 'independent' ||
        baseline.score === null || posttest.score === null || (posttest.novelty !== 'isomorphic' && posttest.novelty !== 'transfer') ||
        Date.parse(baseline.occurredAt) >= start || Date.parse(posttest.occurredAt) < start + 3 * day ||
        Date.parse(posttest.occurredAt) > start + 14 * day) {
      unresolved++;
      continue;
    }
    for (const ref of [baseline.submission, posttest.submission]) {
      if (seen.has(ref.id)) return false;
      seen.add(ref.id);
      refs.push(ref);
    }
    eligible++;
    sum += posttest.score - baseline.score;
  }
  if (eligible < minEligible)
    return row(value, ['kind', 'reason']) && value.kind === 'unknown' &&
      value.reason === `已满 14 天的可比独立前后测不足（${eligible}/${minEligible}）。`;
  if (!row(value, ['kind', 'value']) || value.kind !== 'value') return false;
  const result = value.value;
  if (!row(result, [...identityKeys, 'verdict', 'interval', 'pairedMean', 'eligible', 'pending', 'unresolved', 'verificationRefs']) ||
      result.playbookId !== input.playbookId || result.version !== input.version || result.strategyId !== input.strategyId ||
      result.eligible !== eligible || result.pending !== pending || result.unresolved !== unresolved ||
      result.pairedMean !== sum / eligible || !Array.isArray(result.interval) || result.interval.length !== 2 ||
      !Array.isArray(result.verificationRefs) || result.verificationRefs.length !== refs.length) return false;
  const closed = eligible + unresolved;
  const radius = Math.sqrt(2 * Math.log(40) / closed);
  const low = Math.max(-1, (sum - unresolved) / closed - radius);
  const high = Math.min(1, (sum + unresolved) / closed + radius);
  const [sentLow, sentHigh] = result.interval;
  const verdict = (lo: number, hi: number) => lo > 0 ? 'positive' : hi < 0 ? 'negative' : 'inconclusive';
  // libm and V8 may round the log/sqrt by an ulp. Never tolerate a change of verdict.
  if (!bounded(sentLow, -1, 1) || !bounded(sentHigh, sentLow, 1) || Math.abs(sentLow - low) > Number.EPSILON ||
      Math.abs(sentHigh - high) > Number.EPSILON || result.verdict !== verdict(low, high) ||
      result.verdict !== verdict(sentLow, sentHigh)) return false;
  return [...result.verificationRefs].every((sent, index) => {
    const ref = refs[index];
    return ref !== undefined && witness(sent) && sent.id === ref.id && sent.rev === ref.rev && sent.accessEpoch === ref.accessEpoch;
  });
}

type Lift2Witness = VerificationRef;
type Lift2Attempt = { submission: Lift2Witness; occurredAt: string; score: number; pPrior: number };
type Lift2Episode = {
  exposure: Lift2Witness; exposedAt: string; feedback: 'used' | 'negative';
  coExposureCount: number; resistanceCount?: number; attempts: readonly Lift2Attempt[];
};
type Lift2Arm = { submission: Lift2Witness; occurredAt: string; score: number | null; independent: boolean; novelty?: string };
type Lift2Pair = { intervention: Lift2Witness; deliveredAt: string; baseline: Lift2Arm | null; posttest: Lift2Arm | null };
type Lift2Input = {
  playbookId: string; version: number; strategyId: string; polarity: 'effective' | 'anti_pattern';
  asOf: string; episodes: readonly Lift2Episode[]; pairs: readonly Lift2Pair[];
};

function arm(value: unknown, novelty: boolean): value is Lift2Arm | null {
  if (value === null) return true;
  const keys = novelty ? ['submission', 'occurredAt', 'score', 'independent', 'novelty'] : ['submission', 'occurredAt', 'score', 'independent'];
  if (!row(value, keys) && !(novelty === false && row(value, [...keys, 'novelty']))) return false;
  if (!witness(value.submission) || !timestamp(value.occurredAt) || typeof value.independent !== 'boolean') return false;
  if (value.score !== null && !bounded(value.score, 0, 1)) return false;
  if ('novelty' in value && value.novelty !== undefined && !['same', 'isomorphic', 'transfer'].includes(value.novelty as string)) return false;
  return true;
}

function attempt(value: unknown): value is Lift2Attempt {
  return row(value, ['submission', 'occurredAt', 'score', 'pPrior']) &&
    witness(value.submission) && timestamp(value.occurredAt) &&
    bounded(value.score, 0, 1) && bounded(value.pPrior, 0, 1);
}

function episode(value: unknown): value is Lift2Episode {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v).sort();
  const base = ['attempts', 'coExposureCount', 'exposedAt', 'exposure', 'feedback'];
  const withResistance = [...base, 'resistanceCount'].sort();
  if (JSON.stringify(keys) !== JSON.stringify(base) && JSON.stringify(keys) !== JSON.stringify(withResistance)) return false;
  if (!witness(v.exposure) || !timestamp(v.exposedAt) || (v.feedback !== 'used' && v.feedback !== 'negative')) return false;
  if (!integer(v.coExposureCount, 1) || (v.coExposureCount as number) > 16) return false;
  if ('resistanceCount' in v && (!integer(v.resistanceCount, 0) || (v.resistanceCount as number) > 64)) return false;
  return Array.isArray(v.attempts) && v.attempts.length <= 64 && v.attempts.every(attempt);
}

function pair(value: unknown): value is Lift2Pair {
  return row(value, ['intervention', 'deliveredAt', 'baseline', 'posttest']) &&
    witness(value.intervention) && timestamp(value.deliveredAt) &&
    arm(value.baseline, false) && arm(value.posttest, true);
}

export function isInterventionLiftV2Input(value: unknown): value is Lift2Input {
  return row(value, ['playbookId', 'version', 'strategyId', 'polarity', 'asOf', 'episodes', 'pairs']) &&
    matches(value.playbookId, /^[0-9A-HJKMNP-TV-Z]{26}$/) && integer(value.version, 1) &&
    typeof value.strategyId === 'string' && value.strategyId.trim().length > 0 &&
    (value.polarity === 'effective' || value.polarity === 'anti_pattern') && timestamp(value.asOf) &&
    Array.isArray(value.episodes) && value.episodes.length <= 512 && value.episodes.every(episode) &&
    Array.isArray(value.pairs) && value.pairs.length <= 512 && value.pairs.every(pair);
}

export function isInterventionLiftV2Outcome(value: unknown, input: Lift2Input): value is { kind: 'value'; value: Record<string, unknown> } {
  if (!row(value, ['kind', 'value']) || value.kind !== 'value') return false;
  const result = value.value;
  if (!row(result, ['playbookId', 'version', 'strategyId', 'polarity', 'summary', 'verificationRefs'])) return false;
  if (result.playbookId !== input.playbookId || result.version !== input.version ||
      result.strategyId !== input.strategyId || result.polarity !== input.polarity) return false;
  const summary = result.summary;
  if (!row(summary, ['verdict', 'muHat', 'probPositive', 'nEff', 'distinctDays', 'eligiblePairs', 'lastEvidenceAt', 'computedAt', 'reason']))
    return false;
  const confirmed = input.polarity === 'anti_pattern' ? 'anti_verified' : 'verified';
  if (![confirmed, 'demoted', 'stale_review', 'inconclusive'].includes(summary.verdict as string) ||
      summary.computedAt !== input.asOf || typeof summary.reason !== 'string' ||
      !bounded(summary.muHat, -1, 1) || !bounded(summary.probPositive, 0, 1) ||
      !bounded(summary.nEff, 0, 512) || !integer(summary.distinctDays, 0) ||
      !integer(summary.eligiblePairs, 0) || summary.eligiblePairs > input.pairs.length ||
      (summary.lastEvidenceAt !== null &&
        (!timestamp(summary.lastEvidenceAt) || summary.lastEvidenceAt > input.asOf))) return false;

  // Check the evidence envelope. Statistics and verdict selection belong to Python.
  const key = ({ id, rev, accessEpoch }: VerificationRef) => JSON.stringify([id, rev, accessEpoch]);
  const expected = new Map<string, number>();
  const add = (ref: VerificationRef) => expected.set(key(ref), (expected.get(key(ref)) ?? 0) + 1);
  const asOf = Date.parse(input.asOf);
  for (const episode of input.episodes) {
    const start = Date.parse(episode.exposedAt);
    if (start > asOf) continue;
    add(episode.exposure);
    for (const attempt of episode.attempts) {
      const at = Date.parse(attempt.occurredAt);
      if (at <= asOf && at - start >= day && at - start <= 21 * day) add(attempt.submission);
    }
  }
  for (const { intervention, deliveredAt, baseline, posttest } of input.pairs) {
    const start = Date.parse(deliveredAt);
    if (start > asOf) continue;
    add(intervention);
    if (asOf - start < 14 * day || !baseline?.independent || !posttest?.independent ||
        baseline.score === null || posttest.score === null || Date.parse(baseline.occurredAt) >= start ||
        !['isomorphic', 'transfer'].includes(posttest.novelty ?? '')) continue;
    const gap = Date.parse(posttest.occurredAt) - start;
    if (gap >= 3 * day && gap <= 14 * day) {
      add(baseline.submission);
      add(posttest.submission);
    }
  }
  if (!Array.isArray(result.verificationRefs)) return false;
  for (const ref of result.verificationRefs) {
    if (!witness(ref)) return false;
    const id = key(ref);
    const count = expected.get(id);
    if (!count) return false;
    if (count === 1) expected.delete(id);
    else expected.set(id, count - 1);
  }
  return expected.size === 0;
}

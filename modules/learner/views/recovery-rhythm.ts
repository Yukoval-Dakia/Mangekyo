import { detectSafetyFallback, type AutonomyGuardState } from './autonomy-fading.ts';
import { rebuttalTargets, type CognitiveRebuttalRecord } from './evidence-slice-v2.ts';

const dayMs = 86_400_000;

export type RecoveryPair = {
  readonly fellAt: string;
  readonly recoveredAt: string;
  readonly gapDays: number;
  readonly fellKind: 'incorrect' | 'partial';
  readonly fellOrdinal: number;
  readonly recoveredOrdinal: number;
  readonly attemptOrdinals: readonly [number, number, number];
  readonly windowTruncated?: true;
};

export type RecoveryObservation = {
  readonly conceptId: string;
  readonly submission: { readonly id: string; readonly rev: number };
  readonly itemId?: string;
  readonly occurredAt: string;
  readonly outcome: 'correct' | 'incorrect' | 'partial' | 'unknown';
  readonly exposure: { readonly kind: 'independent' | 'exposed' | 'unknown' };
};

const observationKey = (row: RecoveryObservation) => JSON.stringify([row.submission.id, row.itemId]);
const byTime = (a: RecoveryObservation, b: RecoveryObservation) =>
  Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || observationKey(a).localeCompare(observationKey(b));

function eligibleAttempts<T extends RecoveryObservation>(
  observations: readonly T[], rebuttals: readonly CognitiveRebuttalRecord[], asOf: string,
) {
  const cutoff = Date.parse(asOf);
  const candidates = observations.filter(row => row.exposure.kind === 'independent' &&
    Number.isFinite(Date.parse(row.occurredAt)) && Date.parse(row.occurredAt) <= cutoff);
  const unique = [...new Map(candidates.map(row => [observationKey(row), row])).values()].sort(byTime);
  const events = unique.map(row => ({
    ref: row.itemId ? `${row.submission.id}#${row.itemId}` : row.submission.id,
    fact_ref: row.submission, rev: row.submission.rev, ...(row.itemId !== undefined && { item_id: row.itemId }),
    occurred_at: row.occurredAt, concept_ids: [row.conceptId], help_level: 'independent' as const, outcome: row.outcome,
  }));
  const rejected = new Set(rebuttals
    .filter(({ data }) => Date.parse(data.declaredAt) <= cutoff)
    .flatMap(({ data }) => rebuttalTargets(events, data)));
  return unique.filter((_, index) => !rejected.has(index));
}

function latestRecoveryPair(attempts: readonly RecoveryObservation[], windowTruncated = false): RecoveryPair | undefined {
  for (let index = attempts.length - 1; index >= 2; index--) {
    const [prior, fell, recovered] = [attempts[index - 2]!, attempts[index - 1]!, attempts[index]!];
    if (prior.outcome !== 'correct' || recovered.outcome !== 'correct') continue;
    if (fell.outcome !== 'incorrect' && fell.outcome !== 'partial') continue;
    const fellMs = Date.parse(fell.occurredAt);
    const recoveredMs = Date.parse(recovered.occurredAt);
    if (Date.parse(prior.occurredAt) >= fellMs || fellMs >= recoveredMs) continue;
    return {
      fellAt: fell.occurredAt, recoveredAt: recovered.occurredAt,
      gapDays: Math.floor((recoveredMs - fellMs) / dayMs), fellKind: fell.outcome,
      fellOrdinal: index, recoveredOrdinal: index + 1, attemptOrdinals: [index - 1, index, index + 1],
      ...(windowTruncated ? { windowTruncated: true as const } : {}),
    };
  }
  return undefined;
}

export function projectRecoveryRhythms<T extends RecoveryObservation>(
  observations: readonly T[], rebuttals: readonly CognitiveRebuttalRecord[], asOf: string, guard: AutonomyGuardState,
  options?: { readonly windowTruncated?: boolean },
) {
  const rhythms = new Map<string, { pair: RecoveryPair; attempts: { observation: T; ordinal: number }[] }>();
  if (detectSafetyFallback(guard)) return rhythms;
  const rebuttalsByConcept = Map.groupBy(rebuttals, ({ data }) => data.conceptId);
  for (const [concept, rows] of Map.groupBy(observations, row => row.conceptId)) {
    const sequence = eligibleAttempts(rows, rebuttalsByConcept.get(concept) ?? [], asOf);
    const pair = latestRecoveryPair(sequence, options?.windowTruncated);
    if (!pair) continue;
    const attempts = sequence.flatMap((observation, index) => {
      const ordinal = index + 1;
      return ordinal > sequence.length - 4 || pair.attemptOrdinals.includes(ordinal) ? [{ observation, ordinal }] : [];
    });
    rhythms.set(concept, { pair, attempts });
  }
  return rhythms;
}

export function recoveryRhythmCaption(pair: RecoveryPair) {
  const gap = pair.gapDays === 0 ? '不到一天' : `隔 ${pair.gapDays} 天`;
  const fall = pair.fellKind === 'incorrect' ? '这期间你忘了它一次' : '这期间你卡住过一次';
  const recovered = pair.windowTruncated ? '之后自己想起来了' : `第 ${pair.recoveredOrdinal} 次自己想起来了`;
  return `· ${gap} · ${fall} → ${recovered}`;
}

function relativeElapsed(at: string, asOf: string) {
  const days = Math.floor((Date.parse(asOf) - Date.parse(at)) / dayMs);
  if (days < 1) return '不到一天前';
  if (days < 7 || days % 7 !== 0) return `${days} 天前`;
  return days === 7 ? '一周前' : `${days / 7} 周前`;
}

export function projectRecoveryFootnotes(
  reviews: readonly { readonly id: string; readonly conceptIds: readonly string[] }[],
  rhythms: ReadonlyMap<string, { readonly pair: RecoveryPair }>, asOf: string,
) {
  const footnotes: Record<string, string> = Object.create(null);
  const used = new Set<string>();
  for (const { id, conceptIds } of reviews) {
    const concept = conceptIds.find(cid => !used.has(cid) && rhythms.has(cid));
    if (concept === undefined || Object.hasOwn(footnotes, id)) continue;
    const { pair } = rhythms.get(concept)!;
    const fell = relativeElapsed(pair.fellAt, asOf);
    const recovered = relativeElapsed(pair.recoveredAt, asOf);
    const fall = pair.fellKind === 'incorrect' ? '忘了这部分' : '在这部分卡住过';
    footnotes[id] = `你 ${fell}${fall}，${recovered}自己想起来了——今天再确认一次`;
    used.add(concept);
    if (used.size === 2) break;
  }
  return footnotes;
}

import { hasExactKeys, hasKeys, isBoundedNumber, isNonEmptyString, isSafeInt, isUtcTimestamp } from './schema-helpers.ts';
import { isCanonicalEvidenceSlice, type ItemPacingEvidence, type WireSlice as PacingSlice } from './schema.ts';

export const examPacingMethod = 'plan/exam-pacing@1';
export const examTimeValueMethod = 'plan/exam-pacing@2';

type Score = { earned: number; maximum: number };
type Ref = ItemPacingEvidence['attempt_ref'];
type InputRow = { id: string; effective_duration_ms?: number | null; score?: Score | null };
type ExamPacingInput = { attempts: InputRow[] } | PacingSlice;
type ExamTimeValueInput = { readonly slice: PacingSlice; readonly attempt_ref: Ref };

const fields = ['effective_duration_ms', 'score'] as const;
const basis = ['paper_key', 'scale_key'] as const;
const canonicalFields = [...fields, ...basis] as const;
const LATER_CONTEXTS = new Set(['timely-skip-with-later-credit', 'overrun-with-later-shortfall']);
const TIME_VALUE_STATES = new Set(['steady', 'fast-slip', 'time-sink', 'recovered-skip', 'unknown']);

const isDuration = (value: unknown): value is number => isSafeInt(value, 1, 86_400_000);
const isItemDuration = (value: unknown): value is number => isSafeInt(value, 0, 86_400_000);
const isRef = (value: unknown): value is Ref =>
  hasExactKeys(value, ['id', 'rev']) && isNonEmptyString(value.id) && isSafeInt(value.rev, 1);
const isScore = (value: unknown): value is Score =>
  hasExactKeys(value, ['earned', 'maximum']) && typeof value.maximum === 'number'
  && Number.isFinite(value.maximum) && value.maximum > 0 && isBoundedNumber(value.earned, 0, value.maximum);

function isAttempts<T extends { id: string }>(value: unknown, valid: (row: unknown) => row is T): value is T[] {
  return Array.isArray(value) && value.length <= 8 && value.every(valid)
    && new Set(value.map(row => row.id)).size === value.length;
}

function isInputRow(value: unknown): value is InputRow {
  return hasKeys(value, ['id'], fields) && isNonEmptyString(value.id)
    && (!Object.hasOwn(value, 'effective_duration_ms') || value.effective_duration_ms === null || isDuration(value.effective_duration_ms))
    && (!Object.hasOwn(value, 'score') || value.score === null || isScore(value.score));
}

function eligiblePacingRefs(slice: PacingSlice): string[] {
  const deadlines = new Map<string, number>();
  for (const { ref, at } of slice.constraints.deadlines) {
    deadlines.set(ref, Math.min(deadlines.get(ref) ?? Infinity, Date.parse(at)));
  }
  const omitted = new Set(slice.omissions?.map(({ ref }) => JSON.stringify([ref.id, ref.rev])));
  const cutoff = Date.parse(slice.as_of_at);
  return slice.events
    .filter(event => {
      if (!event.exam_pacing || omitted.has(JSON.stringify([event.ref, event.rev]))) return false;
      const limit = Math.min(cutoff, deadlines.get(event.ref) ?? Infinity, deadlines.get(event.exam_pacing.paper_key ?? '') ?? Infinity);
      return Date.parse(event.occurred_at) <= limit;
    })
    .map(event => event.ref);
}

export function isExamPacingInput(value: unknown): value is ExamPacingInput {
  if (hasExactKeys(value, ['attempts'])) return isAttempts(value.attempts, isInputRow);
  if (!isCanonicalEvidenceSlice(value)) return false;
  const okEvents = value.events.every(event => {
    const item = event.exam_pacing_item;
    if (item) {
      return isNonEmptyString(event.ref) && isNonEmptyString(item.item_id) && item.position <= item.item_count
        && (item.score === undefined || isNonEmptyString(item.scale_key))
        && (event.effective_duration_ms === undefined || isItemDuration(event.effective_duration_ms));
    }
    const details = event.exam_pacing;
    return details === undefined || (
      isNonEmptyString(event.ref) && hasKeys(details, [], [...basis, 'score'])
      && basis.every(field => !Object.hasOwn(details, field) || isNonEmptyString(details[field]))
      && (!Object.hasOwn(details, 'score') || isScore(details.score))
    );
  });
  if (!okEvents) return false;
  const refs = eligiblePacingRefs(value);
  return new Set(refs).size === refs.length;
}

function isOutputRow(value: unknown): value is { id: string; kind: 'observed' | 'unknown' } {
  if (hasExactKeys(value, ['id', 'kind', 'missing']) && value.kind === 'unknown') {
    const missing = value.missing;
    if (!isNonEmptyString(value.id) || !Array.isArray(missing) || !missing.length) return false;
    const listed = canonicalFields.filter(field => missing.includes(field));
    return listed.length === missing.length && listed.every((field, i) => field === missing[i]);
  }
  return hasKeys(value, ['id', 'kind', ...fields, 'score_rate'], basis) && isNonEmptyString(value.id)
    && (basis.every(field => isNonEmptyString(value[field])) || basis.every(field => !Object.hasOwn(value, field)))
    && value.kind === 'observed' && isDuration(value.effective_duration_ms) && isScore(value.score)
    && value.score_rate === value.score.earned / value.score.maximum;
}

const isItemAnchor = (value: Record<string, unknown>) =>
  isNonEmptyString(value.item_id) && isSafeInt(value.position, 1) && isRef(value.evidence_ref) && isUtcTimestamp(value.occurred_at);

const isObservationBlock = (value: unknown, validItem: (item: unknown) => boolean) =>
  (hasExactKeys(value, ['kind']) && value.kind === 'unknown')
  || (hasExactKeys(value, ['kind', 'items']) && value.kind === 'observed' && Array.isArray(value.items) && value.items.length > 0 && value.items.every(validItem));

function isWithinAttemptRow(value: unknown): boolean {
  if (!hasExactKeys(value, ['attempt_ref', 'process', 'later_scores']) || !isRef(value.attempt_ref)) return false;
  const validProcess = (item: unknown) =>
    hasKeys(item, ['item_id', 'position', 'evidence_ref', 'occurred_at'],
      ['skipped', 'returned', 'estimated_duration_ms', 'effective_duration_ms', 'over_estimate', 'later_score_context'])
    && isItemAnchor(item)
    && (item.skipped === undefined || item.skipped === true)
    && (item.returned === undefined || item.returned === true)
    && (item.estimated_duration_ms === undefined || isItemDuration(item.estimated_duration_ms))
    && (item.effective_duration_ms === undefined || isItemDuration(item.effective_duration_ms))
    && (item.over_estimate === undefined || typeof item.over_estimate === 'boolean')
    && (item.later_score_context === undefined || (typeof item.later_score_context === 'string' && LATER_CONTEXTS.has(item.later_score_context)));
  const validLater = (item: unknown) =>
    hasExactKeys(item, ['item_id', 'position', 'evidence_ref', 'occurred_at', 'score']) && isItemAnchor(item) && isScore(item.score);
  return isObservationBlock(value.process, validProcess) && isObservationBlock(value.later_scores, validLater);
}

export function isExamPacingResult(value: unknown, input?: ExamPacingInput): boolean {
  if (!hasKeys(value, ['method_version', 'attempts', 'strategy'], ['within_attempt'])
    || value.method_version !== examPacingMethod || !isAttempts(value.attempts, isOutputRow)) return false;
  if (Object.hasOwn(value, 'within_attempt')
    && ((input && 'attempts' in input) || !Array.isArray(value.within_attempt) || !value.within_attempt.every(isWithinAttemptRow))) {
    return false;
  }
  if (input && 'attempts' in input
    && (value.attempts.length !== input.attempts.length || !value.attempts.every((row, i) => row.id === input.attempts[i]?.id))) {
    return false;
  }
  const observedIds = new Set(value.attempts.filter(row => row.kind === 'observed').map(row => row.id));
  const strategy = value.strategy;
  if (hasExactKeys(strategy, ['kind', 'reason']) && strategy.kind === 'unknown') {
    return strategy.reason === 'insufficient-comparable-attempts';
  }
  if (!hasExactKeys(strategy, ['kind', 'comparisons']) || strategy.kind !== 'observed' || !Array.isArray(strategy.comparisons)) {
    return false;
  }
  return strategy.comparisons.every(row =>
    hasExactKeys(row, ['slower_attempt_id', 'faster_attempt_id', 'extra_duration_ms', 'score_rate_gap'])
    && typeof row.slower_attempt_id === 'string' && observedIds.has(row.slower_attempt_id)
    && typeof row.faster_attempt_id === 'string' && observedIds.has(row.faster_attempt_id)
    && row.slower_attempt_id !== row.faster_attempt_id && isDuration(row.extra_duration_ms) && isBoundedNumber(row.score_rate_gap, 0, 1),
  );
}

export function isExamTimeValueInput(value: unknown): value is ExamTimeValueInput {
  return hasExactKeys(value, ['slice', 'attempt_ref']) && isRef(value.attempt_ref) && isCanonicalEvidenceSlice(value.slice);
}

export function isExamTimeValueResult(value: unknown, input: ExamTimeValueInput): boolean {
  const matchesHeader = (obj: Record<string, unknown>) =>
    obj.method_version === examTimeValueMethod && isRef(obj.attempt_ref)
    && obj.attempt_ref.id === input.attempt_ref.id && obj.attempt_ref.rev === input.attempt_ref.rev;
  if (hasExactKeys(value, ['method_version', 'attempt_ref', 'kind']) && value.kind === 'unknown') return matchesHeader(value);
  if (!hasExactKeys(value, ['method_version', 'attempt_ref', 'kind', 'items', 'total_duration_ms', 'summary'])
    || value.kind !== 'observed' || !matchesHeader(value) || !Array.isArray(value.items) || value.items.length === 0
    || !isNonEmptyString(value.summary) || !isDuration(value.total_duration_ms)) return false;
  let sum = 0;
  let prevPos = 0;
  const seenItems = new Set<string>();
  for (const item of value.items) {
    if (!hasExactKeys(item, ['item_id', 'position', 'effective_duration_ms', 'state'])
      || !isNonEmptyString(item.item_id) || seenItems.has(item.item_id)
      || !isSafeInt(item.position, prevPos + 1) || !isItemDuration(item.effective_duration_ms)
      || typeof item.state !== 'string' || !TIME_VALUE_STATES.has(item.state)) return false;
    seenItems.add(item.item_id);
    prevPos = item.position;
    sum += item.effective_duration_ms;
  }
  return sum === value.total_duration_ms;
}

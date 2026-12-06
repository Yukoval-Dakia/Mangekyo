import type {
  BeliefTime,
  BusWitness,
  CanonicalEvidenceSliceV1,
  Directive,
  FactReadOptions,
  FactSnapshot,
  Hypothesis,
  LearnerId,
  RefusalBoundary,
  Tick,
} from '@mangekyo/kernel';
import { allows, instant, isAttemptEvidenceType, record, text, witness, witnessIdentity, type Witness } from './views/memory-evidence.ts';

export type { RefusalBoundary } from '@mangekyo/kernel';
export type AsOf = { validAt: string; knownAt: string };
export type HypothesisStage = Hypothesis<unknown, unknown>['status'];

export function sameWitness(a: Witness, b: Witness): boolean {
  return witnessIdentity(a) === witnessIdentity(b);
}

export function refusalBoundary(value: unknown): RefusalBoundary {
  const fields = record(value);
  const goal = text(fields.goal, 200);
  const intent_key = text(fields.intent_key, 160);
  if (Object.keys(fields).length !== 3 || goal.trim() !== goal || intent_key.trim() !== intent_key) {
    throw new Error('拒绝需要规范的目标与意图键。');
  }
  const condition = record(fields.reopen_condition);
  if (condition.kind === 'learner_request' && Object.keys(condition).length === 1) {
    return { goal, intent_key, reopen_condition: { kind: condition.kind } };
  }
  if (condition.kind === 'at' && Object.keys(condition).length === 2) {
    return { goal, intent_key, reopen_condition: { kind: condition.kind, at: instant(condition.at) } };
  }
  throw new Error('拒绝需要明确的重开条件。');
}

export function blocksRefusal(
  boundary: RefusalBoundary,
  request: { goal: string; intent_key: string; learnerRequested: boolean; at: string },
): boolean {
  if (boundary.goal !== request.goal || boundary.intent_key !== request.intent_key) return false;
  return boundary.reopen_condition.kind === 'at'
    ? instant(request.at) < instant(boundary.reopen_condition.at)
    : !request.learnerRequested;
}

function contains(from: string, until: string | null, at: string): boolean {
  const start = instant(from);
  const end = until === null ? null : instant(until);
  if (end !== null && end < start) throw new Error('时间区间逆序。');
  return start <= at && (end === null || at < end);
}

function isBeliefAsOf(row: BeliefTime, when: AsOf): boolean {
  const at = instant(when.validAt);
  const known = instant(when.knownAt);
  return contains(row.validFrom, row.validTo, at) && contains(row.recordedAt, row.supersededAt, known);
}

export function effectiveDirective<T extends Directive<unknown, unknown>>(directive: T, when: AsOf): T | null {
  if (!isBeliefAsOf(directive, when)) return null;
  if (directive.kind === 'refusal' && directive.refusal.reopen_condition.kind === 'at'
      && instant(directive.refusal.reopen_condition.at) <= instant(when.validAt)) return null;
  return directive;
}

export type MetacognitiveRead = {
  learner: LearnerId;
  purpose: 'teaching' | 'background-research';
  reopen(ref: Witness, options: FactReadOptions, purpose: MetacognitiveRead['purpose']): Promise<FactSnapshot | undefined>;
  observe(source: FactSnapshot, citation: Witness & Record<string, unknown>): Promise<{
    slice: CanonicalEvidenceSliceV1;
    discipline: BusWitness;
    basis: readonly BusWitness[];
  } | undefined>;
};

export async function supportsAcrossDisciplines(
  evidence: readonly unknown[],
  read: MetacognitiveRead,
  when: AsOf,
  observedThrough?: Tick,
): Promise<boolean> {
  async function open(ref: Witness, mode: BusWitness['mode'] = 'following') {
    const fact = await read.reopen(ref, mode === 'following' ? { mode } : { mode, rev: ref.rev }, read.purpose);
    if (fact?.ref.learner === read.learner && allows(fact.purpose, read.purpose)
        && witnessIdentity({ ...fact.ref, accessEpoch: fact.accessEpoch }) === witnessIdentity(ref)) return fact;
    return undefined;
  }
  const subjectsBySource = new Map<string, Set<string>>();
  for (const item of evidence) {
    let citation: Record<string, unknown>;
    let ref: Witness;
    try {
      citation = record(item);
      ref = witness(citation);
    } catch {
      return false;
    }
    const source = await open(ref);
    if (!source || !isAttemptEvidenceType(source.type)) return false;
    const observation = await read.observe(source, { ...citation, ...ref });
    if (!observation || !observation.basis.length) return false;
    const { slice, discipline, basis } = observation;
    if (observedThrough !== undefined && slice.clock_watermark !== observedThrough) return false;
    if (discipline.learner !== read.learner || discipline.type !== 'content.asset') return false;
    for (const basisRef of basis) {
      if (basisRef.learner !== read.learner || (await open(basisRef, basisRef.mode))?.type !== basisRef.type) return false;
    }
    const subject = await open(discipline, discipline.mode);
    if (subject?.type !== discipline.type || !subject.value || typeof subject.value !== 'object'
        || !('kind' in subject.value) || subject.value.kind !== 'discipline') return false;
    const events = slice.events.filter(event => event.ref === ref.id && event.rev === ref.rev);
    const observedAt = Date.parse(slice.as_of_at);
    const cutoff = Math.min(Date.parse(when.validAt), observedAt);
    if (!(observedAt <= Date.parse(when.knownAt)) || !events.length
        || events.some(event => !(Date.parse(event.occurred_at) <= cutoff))
        || slice.omissions?.some(({ ref: omitted }) => omitted.id === ref.id && omitted.rev === ref.rev)) return false;
    if (citation.direction !== 'support') continue;
    if (events.some(event => event.help_level !== 'independent' || event.outcome === 'unknown')) return false;
    const subjects = subjectsBySource.get(ref.id) ?? new Set<string>();
    subjects.add(discipline.id);
    subjectsBySource.set(ref.id, subjects);
  }
  return new Set([...subjectsBySource.values()].flatMap(subjects => subjects.size === 1 ? [...subjects] : [])).size >= 2;
}

type UndoTrace = {
  readonly skillId: string;
  readonly undoToken: string;
  readonly appliedAt: string;
  readonly rolledBackAt: string | null;
};

const undoReviewWindowMs = 14 * 86_400_000;

export function selectUndoReview(
  traces: readonly UndoTrace[],
  reviewedAt: ReadonlyMap<string, string>,
  asOf: string,
) {
  const now = Date.parse(instant(asOf));
  const cutoff = now - undoReviewWindowMs;
  const bySkill = new Map<string, Map<string, boolean>>();
  for (const trace of traces) {
    const applied = Date.parse(instant(trace.appliedAt));
    if (applied <= cutoff || applied > now) continue;
    const rolledBack = trace.rolledBackAt === null ? NaN : Date.parse(instant(trace.rolledBackAt));
    const prior = bySkill.get(trace.skillId) ?? new Map<string, boolean>();
    prior.set(trace.undoToken, prior.get(trace.undoToken) === true || (applied <= rolledBack && rolledBack <= now));
    bySkill.set(trace.skillId, prior);
  }
  const candidates = [];
  for (const [skillId, tokens] of bySkill) {
    const lastReview = reviewedAt.get(skillId);
    if (lastReview && Date.parse(instant(lastReview)) > cutoff) continue;
    const rolledBack = [...tokens.values()].filter(Boolean).length;
    if (rolledBack * 100 > tokens.size * 15) {
      candidates.push({ skillId, field: 'when_not' as const, rolledBack, applied: tokens.size, asOf });
    }
  }
  return candidates.sort((a, b) =>
    b.rolledBack * a.applied - a.rolledBack * b.applied || a.skillId.localeCompare(b.skillId))[0];
}

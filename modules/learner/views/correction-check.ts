import { isFactWitnessMismatch, type BusWitness, type FactSnapshot, type Tick } from '@mangekyo/kernel';
import { sameWitness } from './belief-primitives.ts';
import { allows, instant, type Witness } from './memory-evidence.ts';

export const correctionCheckSuggestedMs = 30_000;
const dayMs = 86_400_000;
const research = 'background-research';
const teaching = 'teaching';
const storage = 'storage';
const retestGoal = '订正后补做一道同壳换数题';
const retestPrefix = 'correction-retest:';

// The host supplies the learner's recorded correction and the exact source question
// from the original incorrect submission, using the same admission clock as Activity.
export type RecordedCorrection = {
  source: BusWitness;
  originalQuestion: BusWitness;
  researchAuthorization?: BusWitness;
  frozenPaper?: BusWitness;
  admittedAt: Tick;
  correctedAt: string;
};

export type CorrectionVariant = {
  question: BusWitness;
  // An opened Content knowledge edge with verified endpoints and proof.
  edge: BusWitness;
  kind: 'variant_of';
  from: Witness;
  to: Witness;
  verification: Witness;
  variant: { relation?: string; spoilsNext: string };
  basis: readonly BusWitness[];
  history: 'unseen' | 'seen' | 'unknown';
};

function isFreshNumbersVariant(original: BusWitness, candidate: CorrectionVariant) {
  const { question, edge, from, to, variant, verification, basis } = candidate;
  return question.id !== original.id && candidate.history === 'unseen' &&
    candidate.kind === 'variant_of' && edge.type === 'content.knowledgeEdge' &&
    variant.relation === 'numbers_only' && variant.spoilsNext === 'none' &&
    basis.some(ref => ref.type === 'content.knowledgeEdgeEvidence' && sameWitness(ref, verification)) &&
    ((sameWitness(original, from) && sameWitness(question, to)) ||
      (sameWitness(original, to) && sameWitness(question, from)));
}

// Use the recipient-authorized reader in the learner transaction. Missing or
// denied witnesses produce undefined. Transient failures propagate for retry.
export type CorrectionReopen = (ref: BusWitness, purpose: typeof teaching | typeof research | typeof storage) => Promise<FactSnapshot | undefined>;

async function matchesCurrent(reopen: CorrectionReopen, learner: BusWitness['learner'], ref: BusWitness,
  purpose: typeof teaching | typeof research | typeof storage) {
  if (ref.learner !== learner) return false;
  const opened = await reopen(ref, purpose).catch(error => {
    if (!isFactWitnessMismatch(error)) throw error;
    return undefined;
  });
  return opened?.ref.learner === learner && opened.type === ref.type && allows(opened.purpose, purpose) &&
    sameWitness({ ...opened.ref, accessEpoch: opened.accessEpoch }, ref);
}

async function current(reopen: CorrectionReopen, correction: RecordedCorrection, basis: readonly BusWitness[], scheduled = false) {
  const { source, originalQuestion, researchAuthorization, frozenPaper } = correction;
  const grant = scheduled ? researchAuthorization : undefined;
  if (grant && (grant.learner !== source.learner || grant.mode !== 'following' ||
      !await matchesCurrent(reopen, source.learner, grant, research))) return false;
  if (!await matchesCurrent(reopen, source.learner, { ...source, mode: 'following' }, grant ? storage : research)) return false;
  if (frozenPaper && !await matchesCurrent(reopen, source.learner, frozenPaper, storage)) return false;
  for (const ref of [originalQuestion, ...basis])
    if (!await matchesCurrent(reopen, source.learner, ref, teaching)) return false;
  return true;
}

function variantBasis(candidate: CorrectionVariant) {
  return [candidate.question, candidate.edge, ...candidate.basis];
}

function todoSource({ id, rev, accessEpoch }: BusWitness) {
  return { id, revision: rev, accessEpoch };
}

function retestIntent(correction: RecordedCorrection, settingsRevision: number) {
  const fireAtMs = Date.parse(instant(correction.correctedAt)) + dayMs;
  return {
    dedupKey: `${retestPrefix}${correction.source.id}:${correction.source.rev}`,
    goal: retestGoal,
    workerProfile: 'deterministic_compute' as const,
    trigger: { kind: 'scheduled' as const, fireAtMs },
    sourceFactRev: todoSource(correction.source),
    refs: [correction.originalQuestion, correction.researchAuthorization, correction.frozenPaper]
      .filter(ref => ref !== undefined).map(todoSource),
    autonomyTier: 1 as const,
    budgetCap: 0,
    settingsRevision,
    expiresAtMs: fireAtMs + dayMs,
  };
}

export type CorrectionRetest = ReturnType<typeof retestIntent>;
type TodoSource = { id: string; revision: number; accessEpoch: string };
type RetestSpec = Omit<CorrectionRetest, 'trigger' | 'workerProfile' | 'autonomyTier' | 'sourceFactRev' | 'refs'> & {
  trigger: { kind: string; fireAtMs?: number };
  workerProfile: string;
  autonomyTier: number;
  sourceFactRev: TodoSource;
  refs: readonly TodoSource[];
  parentTodoId?: string | undefined;
};

// The host supplies a successfully opened pool. An unavailable query must be
// retried by its caller. Schedule on the correction's first committed command.
export async function planCorrectionCheck(reopen: CorrectionReopen, correction: RecordedCorrection,
  pool: readonly CorrectionVariant[], settingsRevision: number, nowMs: number) {
  const correctedAtMs = Date.parse(instant(correction.correctedAt));
  if (!Number.isSafeInteger(nowMs) || nowMs < correctedAtMs ||
      !await current(reopen, correction, [])) return null;
  for (const candidate of pool) {
    if (isFreshNumbersVariant(correction.originalQuestion, candidate) && await current(reopen, correction, variantBasis(candidate))) {
      return { kind: 'offer' as const, variant: candidate, suggestedDurationMs: correctionCheckSuggestedMs };
    }
  }
  return scheduleCorrectionRetest(reopen, correction, settingsRevision, nowMs);
}

export async function scheduleCorrectionRetest(reopen: CorrectionReopen, correction: RecordedCorrection,
  settingsRevision: number, nowMs: number) {
  if (!Number.isSafeInteger(settingsRevision) || settingsRevision < 1) return null;
  const todo = retestIntent(correction, settingsRevision);
  return Number.isSafeInteger(nowMs) && nowMs >= todo.trigger.fireAtMs - dayMs && nowMs < todo.expiresAtMs &&
    await current(reopen, correction, [], true) ? { kind: 'scheduled' as const, todo } : null;
}

// Run in the Todo trigger's eligibility callback and again before accepting
// the dispatched generation. The coordinator checks enabled settings and the
// Work identity/state in the same learner transaction.
export async function correctionRetestDue(reopen: CorrectionReopen, correction: RecordedCorrection,
  spec: RetestSpec, settingsRevision: number, nowMs: number) {
  const expected = retestIntent(correction, settingsRevision);
  const matches = (actual: TodoSource | undefined, ref: TodoSource) =>
    actual?.id === ref.id && actual.revision === ref.revision && actual.accessEpoch === ref.accessEpoch;
  return Number.isSafeInteger(settingsRevision) && settingsRevision > 0 && spec.parentTodoId === undefined &&
    spec.dedupKey === expected.dedupKey && spec.goal === expected.goal &&
    spec.workerProfile === expected.workerProfile && spec.autonomyTier === expected.autonomyTier &&
    spec.budgetCap === 0 && spec.settingsRevision === settingsRevision && spec.trigger.kind === 'scheduled' &&
    spec.trigger.fireAtMs === expected.trigger.fireAtMs && spec.expiresAtMs === expected.expiresAtMs &&
    Number.isSafeInteger(nowMs) && nowMs >= expected.trigger.fireAtMs && nowMs < expected.expiresAtMs &&
    matches(spec.sourceFactRev, expected.sourceFactRev) && spec.refs.length === expected.refs.length &&
    expected.refs.every((ref, index) => matches(spec.refs[index], ref)) &&
    await current(reopen, correction, [], true);
}

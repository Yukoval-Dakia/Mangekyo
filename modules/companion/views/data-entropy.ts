/** MAN-24 two-strike zero-effect circuit: distinct from the older 3-strike maintenance breaker. */
export const DREAMING_ZERO_EFFECT_BREAKER_STRIKES = 2;
export const ZERO_EFFECT_BASE_BACKOFF_MS = 2 * 60 * 60_000;
export const ZERO_EFFECT_MAX_BACKOFF_MS = 48 * 60 * 60_000;

export type ZeroEffectOutcome = { readonly wroteFactCount: number; readonly atMs: number };

export function zeroEffectCircuitState(
  outcomes: readonly ZeroEffectOutcome[], nowMs: number,
): { readonly open: boolean; readonly strikes: number; readonly cooldownUntilMs: number | null } {
  const ordered = [...outcomes].sort((a, b) => b.atMs - a.atMs);
  let strikes = 0;
  for (const outcome of ordered) {
    if (outcome.wroteFactCount > 0) break;
    strikes += 1;
    if (strikes >= DREAMING_ZERO_EFFECT_BREAKER_STRIKES) break;
  }
  if (strikes < DREAMING_ZERO_EFFECT_BREAKER_STRIKES) return { open: false, strikes, cooldownUntilMs: null };
  const last = ordered[0]?.atMs ?? nowMs;
  const backoff = Math.min(ZERO_EFFECT_MAX_BACKOFF_MS, ZERO_EFFECT_BASE_BACKOFF_MS * 2 ** (strikes - DREAMING_ZERO_EFFECT_BREAKER_STRIKES));
  const cooldownUntilMs = last + backoff;
  return { open: cooldownUntilMs > nowMs, strikes, cooldownUntilMs };
}

export type DataEntropyDimension =
  | 'orphan_knowledge_nodes' | 'unverified_questions' | 'unclustered_questions' | 'bloated_textbook_pages'
  | 'stale_memory_assertions' | 'disputed_playbooks' | 'stale_verified_playbooks'
  | 'ready_for_lift_recompute' | 'stale_exam_specs' | 'expired_local_overlays';

export type EntropyDebtItem = {
  readonly dimension: DataEntropyDimension; readonly subjectId: string; readonly detail: string;
  readonly ageDays: number; readonly weight: number;
};

const ENTROPY_SPEC: Readonly<Record<DataEntropyDimension, readonly [base: number, divisor?: number]>> = {
  disputed_playbooks: [6, 10],
  stale_exam_specs: [5, 10],
  expired_local_overlays: [4, 12],
  ready_for_lift_recompute: [4],
  stale_verified_playbooks: [3, 15],
  orphan_knowledge_nodes: [3, 20],
  unverified_questions: [2.5],
  stale_memory_assertions: [2, 30],
  bloated_textbook_pages: [2],
  unclustered_questions: [1.5],
};

export function entropyWeight(dimension: DataEntropyDimension, ageDays: number): number {
  const [base, divisor] = ENTROPY_SPEC[dimension];
  return divisor ? base + Math.max(0, Math.min(180, ageDays)) / divisor : base;
}

export function rankEntropyDebts(items: readonly EntropyDebtItem[], topK: number): readonly EntropyDebtItem[] {
  return [...items].sort((a, b) => b.weight - a.weight).slice(0, Math.max(1, topK));
}

export type DreamingNetEntropyStats = {
  readonly duplicateConceptsBefore: number; readonly duplicateConceptsAfter: number;
  readonly unverifiedQuestionsBefore: number; readonly unverifiedQuestionsAfter: number;
  readonly deadCitationCount: number; readonly staleMemoryCleared: number;
};

export function netEntropyReduction(stats: DreamingNetEntropyStats): number {
  return (stats.duplicateConceptsBefore - stats.duplicateConceptsAfter) * 3
    + (stats.unverifiedQuestionsBefore - stats.unverifiedQuestionsAfter) * 2.5
    - stats.deadCitationCount * 4
    + stats.staleMemoryCleared * 1.5;
}

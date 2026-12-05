import type { Json } from '@mangekyo/kernel';

/** MAN-24 two-strike zero-effect circuit: distinct from the older 3-strike maintenance breaker. */
export const DREAMING_ZERO_EFFECT_BREAKER_STRIKES = 2;
export const ZERO_EFFECT_BASE_BACKOFF_MS = 2 * 60 * 60_000;
export const ZERO_EFFECT_MAX_BACKOFF_MS = 48 * 60 * 60_000;

export type ZeroEffectOutcome = { readonly wroteFactCount: number; readonly atMs: number };

/**
 * A subtask circuit opens after DREAMING_ZERO_EFFECT_BREAKER_STRIKES consecutive
 * runs with zero persisted writes. The backoff doubles per strike past the first.
 */
export function zeroEffectCircuitState(
  outcomes: readonly ZeroEffectOutcome[],
  nowMs: number,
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
  | 'orphan_knowledge_nodes'
  | 'unverified_questions'
  | 'unclustered_questions'
  | 'bloated_textbook_pages'
  | 'stale_memory_assertions'
  | 'disputed_playbooks'
  | 'stale_verified_playbooks'
  | 'ready_for_lift_recompute'
  | 'stale_exam_specs'
  | 'expired_local_overlays';

export type EntropyDebtItem = {
  readonly dimension: DataEntropyDimension;
  readonly subjectId: string;
  readonly detail: string;
  readonly ageDays: number;
  readonly weight: number;
};

/** Deterministic per-dimension severity weights; age in days scales linearly up to the cap. */
export function entropyWeight(dimension: DataEntropyDimension, ageDays: number): number {
  const clamped = Math.max(0, Math.min(180, ageDays));
  switch (dimension) {
    case 'disputed_playbooks': return 6 + clamped / 10;
    case 'stale_exam_specs': return 5 + clamped / 10;
    case 'expired_local_overlays': return 4 + clamped / 12;
    case 'ready_for_lift_recompute': return 4;
    case 'stale_verified_playbooks': return 3 + clamped / 15;
    case 'orphan_knowledge_nodes': return 3 + clamped / 20;
    case 'unverified_questions': return 2.5;
    case 'stale_memory_assertions': return 2 + clamped / 30;
    case 'bloated_textbook_pages': return 2;
    case 'unclustered_questions': return 1.5;
  }
}

export function rankEntropyDebts(items: readonly EntropyDebtItem[], topK: number): readonly EntropyDebtItem[] {
  return [...items].sort((a, b) => b.weight - a.weight).slice(0, Math.max(1, topK));
}

/** Net-entropy-reduction bookkeeping for one dreaming cycle. */
export type DreamingNetEntropyStats = {
  readonly duplicateConceptsBefore: number;
  readonly duplicateConceptsAfter: number;
  readonly unverifiedQuestionsBefore: number;
  readonly unverifiedQuestionsAfter: number;
  readonly deadCitationCount: number;
  readonly staleMemoryCleared: number;
};

export function netEntropyReduction(stats: DreamingNetEntropyStats): number {
  return (
    (stats.duplicateConceptsBefore - stats.duplicateConceptsAfter) * 3
    + (stats.unverifiedQuestionsBefore - stats.unverifiedQuestionsAfter) * 2.5
    - stats.deadCitationCount * 4
    + stats.staleMemoryCleared * 1.5
  );
}

export function dreamingStatsJson(stats: DreamingNetEntropyStats): Json {
  return JSON.parse(JSON.stringify(stats)) as Json;
}

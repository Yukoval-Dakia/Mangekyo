import {
  DREAMING_ZERO_EFFECT_BREAKER_STRIKES, netEntropyReduction, zeroEffectCircuitState,
  type DreamingNetEntropyStats, type ZeroEffectOutcome,
} from '../../modules/companion/data-entropy.ts';

/** Consecutive hard failures (model/transport/store) that trip the dreaming circuit. */
export const DREAMING_FAILURE_BREAKER_STRIKES = 3;
export const DREAMING_FAILURE_BASE_BACKOFF_MS = 60 * 60_000;
export const DREAMING_FAILURE_MAX_BACKOFF_MS = 24 * 60 * 60_000;

export type DreamingFailureRecord = { readonly failed: boolean; readonly atMs: number };

/**
 * 3-failure circuit: three consecutive failed cycles open the circuit with
 * exponential backoff; any success closes it immediately.
 */
export function dreamingFailureCircuitState(
  failures: readonly DreamingFailureRecord[],
  nowMs: number,
): { readonly open: boolean; readonly strikes: number; readonly cooldownUntilMs: number | null } {
  const ordered = [...failures].sort((a, b) => b.atMs - a.atMs);
  let strikes = 0;
  for (const record of ordered) {
    if (!record.failed) break;
    strikes += 1;
    if (strikes >= DREAMING_FAILURE_BREAKER_STRIKES) break;
  }
  if (strikes < DREAMING_FAILURE_BREAKER_STRIKES) return { open: false, strikes, cooldownUntilMs: null };
  const last = ordered[0]?.atMs ?? nowMs;
  const backoff = Math.min(DREAMING_FAILURE_MAX_BACKOFF_MS, DREAMING_FAILURE_BASE_BACKOFF_MS * 2 ** (strikes - DREAMING_FAILURE_BREAKER_STRIKES));
  const cooldownUntilMs = last + backoff;
  return { open: cooldownUntilMs > nowMs, strikes, cooldownUntilMs };
}

export { zeroEffectCircuitState, DREAMING_ZERO_EFFECT_BREAKER_STRIKES, netEntropyReduction };
export type { DreamingNetEntropyStats, ZeroEffectOutcome };

export type DreamingCircuitInput = {
  readonly zeroEffectOutcomes: readonly ZeroEffectOutcome[];
  readonly failures: readonly DreamingFailureRecord[];
  readonly nowMs: number;
};

export type DreamingCircuitDecision =
  | { readonly status: 'run' }
  | { readonly status: 'skip'; readonly reason: 'zero_effect_circuit' | 'failure_circuit'; readonly cooldownUntilMs: number };

/** Combined admission gate: either circuit alone is enough to skip the cycle. */
export function dreamingAdmission(input: DreamingCircuitInput): DreamingCircuitDecision {
  const zero = zeroEffectCircuitState(input.zeroEffectOutcomes, input.nowMs);
  if (zero.open) return { status: 'skip', reason: 'zero_effect_circuit', cooldownUntilMs: zero.cooldownUntilMs ?? input.nowMs };
  const failure = dreamingFailureCircuitState(input.failures, input.nowMs);
  if (failure.open) return { status: 'skip', reason: 'failure_circuit', cooldownUntilMs: failure.cooldownUntilMs ?? input.nowMs };
  return { status: 'run' };
}

/** Wiki-lint finding classes; every class feeds the inquiry backlog rather than direct writes. */
export type WikiLintFindingKind = 'contradiction' | 'orphan_page' | 'coverage_gap' | 'dead_citation';
export type WikiLintFinding = {
  readonly kind: WikiLintFindingKind;
  readonly subjectId: string;
  readonly detail: string;
};

export function wikiLintFindingToInquiryKind(finding: WikiLintFindingKind): 'resolve_textbook_contradiction' | 'revive_orphaned_knowledge' | 'free_exploration' {
  switch (finding) {
    case 'contradiction': return 'resolve_textbook_contradiction';
    case 'orphan_page': return 'revive_orphaned_knowledge';
    case 'coverage_gap':
    case 'dead_citation':
      return 'free_exploration';
  }
}


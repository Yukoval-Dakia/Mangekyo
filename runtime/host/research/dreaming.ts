import {
  DREAMING_ZERO_EFFECT_BREAKER_STRIKES, netEntropyReduction, zeroEffectCircuitState,
  type DreamingNetEntropyStats, type ZeroEffectOutcome,
} from '../../../modules/companion/data-entropy.ts';

export { zeroEffectCircuitState, DREAMING_ZERO_EFFECT_BREAKER_STRIKES, netEntropyReduction };
export type { DreamingNetEntropyStats, ZeroEffectOutcome };

export const DREAMING_FAILURE_BREAKER_STRIKES = 3;
export const DREAMING_FAILURE_BASE_BACKOFF_MS = 60 * 60_000;
export const DREAMING_FAILURE_MAX_BACKOFF_MS = 24 * 60 * 60_000;

export type DreamingFailureRecord = { readonly failed: boolean; readonly atMs: number };
export type DreamingCircuitInput = { readonly zeroEffectOutcomes: readonly ZeroEffectOutcome[]; readonly failures: readonly DreamingFailureRecord[]; readonly nowMs: number };
export type DreamingCircuitDecision =
  | { readonly status: 'run' }
  | { readonly status: 'skip'; readonly reason: 'zero_effect_circuit' | 'failure_circuit'; readonly cooldownUntilMs: number };
export type WikiLintFindingKind = 'contradiction' | 'orphan_page' | 'coverage_gap' | 'dead_citation';
export type WikiLintFinding = { readonly kind: WikiLintFindingKind; readonly subjectId: string; readonly detail: string };

export function dreamingFailureCircuitState(failures: readonly DreamingFailureRecord[], nowMs: number) {
  const ordered = [...failures].sort((a, b) => b.atMs - a.atMs);
  let strikes = 0;
  for (const record of ordered) {
    if (!record.failed || strikes >= DREAMING_FAILURE_BREAKER_STRIKES) break;
    strikes += 1;
  }
  if (strikes < DREAMING_FAILURE_BREAKER_STRIKES) return { open: false, strikes, cooldownUntilMs: null as number | null };
  const backoff = Math.min(DREAMING_FAILURE_MAX_BACKOFF_MS, DREAMING_FAILURE_BASE_BACKOFF_MS * 2 ** (strikes - DREAMING_FAILURE_BREAKER_STRIKES));
  const cooldownUntilMs = (ordered[0]?.atMs ?? nowMs) + backoff;
  return { open: cooldownUntilMs > nowMs, strikes, cooldownUntilMs };
}

export function dreamingAdmission(input: DreamingCircuitInput): DreamingCircuitDecision {
  const zero = zeroEffectCircuitState(input.zeroEffectOutcomes, input.nowMs);
  if (zero.open) return { status: 'skip', reason: 'zero_effect_circuit', cooldownUntilMs: zero.cooldownUntilMs ?? input.nowMs };
  const failure = dreamingFailureCircuitState(input.failures, input.nowMs);
  return failure.open
    ? { status: 'skip', reason: 'failure_circuit', cooldownUntilMs: failure.cooldownUntilMs ?? input.nowMs }
    : { status: 'run' };
}

const WIKI_LINT_INQUIRY_KINDS = {
  contradiction: 'resolve_textbook_contradiction', orphan_page: 'revive_orphaned_knowledge',
  coverage_gap: 'free_exploration', dead_citation: 'free_exploration',
} as const;

export const wikiLintFindingToInquiryKind = (finding: WikiLintFindingKind) => WIKI_LINT_INQUIRY_KINDS[finding];

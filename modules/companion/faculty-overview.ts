import type { FactId } from '@mangekyo/kernel';

/** Medium-beat free exploration share (85% explicit maintenance / 15% roaming). */
export const EXPLORATION_BUDGET_RATIO = 0.15;

export type CadenceBeat = 'fast' | 'medium' | 'slow';
export type OverviewRevisitCandidate = {
  readonly id: FactId; readonly rev: number;
  readonly kind: 'textbook_page' | 'lesson_pack' | 'worksheet' | 'cheatsheet';
  readonly title: string; readonly lastMutatedAt: string; readonly openContradictionCount: number;
};
export type FacultyOverviewPayload = {
  readonly beat: CadenceBeat; readonly generatedAt: string; readonly budgetUsd: number;
  readonly pendingTodos: readonly { readonly id: string; readonly title: string; readonly dueAt?: string }[];
  readonly revisitCandidates: readonly OverviewRevisitCandidate[];
  readonly recentSignals: readonly { readonly kind: string; readonly summary: string; readonly at: string }[];
  readonly dismissedKeys: readonly string[];
  readonly inquiryBacklog: readonly { readonly dedupKey: string; readonly kind: string; readonly rationale: string; readonly attempts: number }[];
  readonly entropyTop: readonly { readonly dimension: string; readonly subjectId: string; readonly detail: string; readonly weight: number }[];
  readonly activeWatches: readonly { readonly dedupKey: string; readonly fireAtMs?: number; readonly expiresAtMs: number }[];
};

/** A beat's decision budget is split deterministically: exploration never exceeds 15% of total. */
export function beatBudgetSplit(beat: CadenceBeat, totalUsd: number): { readonly maintenanceUsd: number; readonly explorationUsd: number } {
  if (!Number.isFinite(totalUsd) || totalUsd <= 0) return { maintenanceUsd: 0, explorationUsd: 0 };
  if (beat === 'fast') return { maintenanceUsd: totalUsd, explorationUsd: 0 };
  const explorationUsd = Math.round(totalUsd * EXPLORATION_BUDGET_RATIO * 10_000) / 10_000;
  return { maintenanceUsd: totalUsd - explorationUsd, explorationUsd };
}

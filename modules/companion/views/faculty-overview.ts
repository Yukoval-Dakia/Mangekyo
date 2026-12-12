/** Medium-beat free exploration share (85% explicit maintenance / 15% roaming). */
export const EXPLORATION_BUDGET_RATIO = 0.15;

export type CadenceBeat = 'fast' | 'medium' | 'slow';

/** A beat's decision budget is split deterministically: exploration never exceeds 15% of total. */
export function beatBudgetSplit(beat: CadenceBeat, totalUsd: number): { readonly maintenanceUsd: number; readonly explorationUsd: number } {
  if (!Number.isFinite(totalUsd) || totalUsd <= 0) return { maintenanceUsd: 0, explorationUsd: 0 };
  if (beat === 'fast') return { maintenanceUsd: totalUsd, explorationUsd: 0 };
  const explorationUsd = Math.round(totalUsd * EXPLORATION_BUDGET_RATIO * 10_000) / 10_000;
  return { maintenanceUsd: totalUsd - explorationUsd, explorationUsd };
}

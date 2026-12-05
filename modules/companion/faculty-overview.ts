import type { FactId } from '@mangekyo/kernel';

/** Medium-beat free exploration share (85% explicit maintenance / 15% roaming). */
export const EXPLORATION_BUDGET_RATIO = 0.15;

export type CadenceBeat = 'fast' | 'medium' | 'slow';

export type OverviewRevisitCandidate = {
  readonly id: FactId;
  readonly rev: number;
  readonly kind: 'textbook_page' | 'lesson_pack' | 'worksheet' | 'cheatsheet';
  readonly title: string;
  readonly lastMutatedAt: string;
  readonly openContradictionCount: number;
};

export type FacultyOverviewPayload = {
  readonly beat: CadenceBeat;
  readonly generatedAt: string;
  readonly pendingTodos: readonly { readonly id: string; readonly title: string; readonly dueAt?: string }[];
  readonly revisitCandidates: readonly OverviewRevisitCandidate[];
  readonly recentSignals: readonly { readonly kind: string; readonly summary: string; readonly at: string }[];
  readonly dismissedKeys: readonly string[];
  readonly inquiryBacklog: readonly { readonly dedupKey: string; readonly kind: string; readonly rationale: string; readonly attempts: number }[];
  readonly entropyTop: readonly { readonly dimension: string; readonly subjectId: string; readonly detail: string; readonly weight: number }[];
  readonly activeWatches: readonly { readonly dedupKey: string; readonly fireAtMs?: number; readonly expiresAtMs: number }[];
  readonly budgetUsd: number;
};

/** A beat's decision budget is split deterministically: exploration never exceeds 15% of total. */
export function beatBudgetSplit(beat: CadenceBeat, totalUsd: number): { readonly maintenanceUsd: number; readonly explorationUsd: number } {
  if (!Number.isFinite(totalUsd) || totalUsd <= 0) return { maintenanceUsd: 0, explorationUsd: 0 };
  if (beat === 'fast') return { maintenanceUsd: totalUsd, explorationUsd: 0 };
  const explorationUsd = Math.round(totalUsd * EXPLORATION_BUDGET_RATIO * 10_000) / 10_000;
  return { maintenanceUsd: totalUsd - explorationUsd, explorationUsd };
}

/** Rank the overview attention queue: entropy debt first, then explicit inquiries, then roaming candidates. */
export function overviewAttentionOrder(payload: FacultyOverviewPayload): readonly (
  | { readonly lane: 'entropy'; readonly key: string }
  | { readonly lane: 'inquiry'; readonly key: string }
  | { readonly lane: 'revisit'; readonly key: string }
)[] {
  const ordered: (
    | { lane: 'entropy'; key: string }
    | { lane: 'inquiry'; key: string }
    | { lane: 'revisit'; key: string }
  )[] = [];
  for (const item of payload.entropyTop) ordered.push({ lane: 'entropy', key: `${item.dimension}:${item.subjectId}` });
  for (const entry of payload.inquiryBacklog) ordered.push({ lane: 'inquiry', key: entry.dedupKey });
  for (const candidate of payload.revisitCandidates) ordered.push({ lane: 'revisit', key: candidate.id });
  return ordered;
}

/** Deterministic cadence gate for a beat: slow beats only start when the weekly audit is due. */
export function beatDue(
  beat: CadenceBeat,
  lastRunAtMs: number | null,
  nowMs: number,
): { readonly due: boolean; readonly nextDueAtMs: number } {
  const interval = beat === 'fast' ? 5 * 60_000 : beat === 'medium' ? 2 * 60 * 60_000 : 7 * 24 * 60 * 60_000;
  if (lastRunAtMs === null) return { due: true, nextDueAtMs: nowMs + interval };
  const next = lastRunAtMs + interval;
  return { due: nowMs >= next, nextDueAtMs: Math.max(next, nowMs + 60_000) };
}

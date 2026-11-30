import type { Experience } from '@mangekyo/kernel';
import { instant, type Witness } from './memory-evidence.ts';

export type RunTrace = {
  runId: string; agentId: string; objective: string; strategyId: string | null;
  environmentVersion: string | null; startedAt: string; finishedAt: string | null; tokenCost: number | null;
};
export type ActionTrace = {runId: string; actionRef: Witness; observationRefs: readonly Witness[]};
export type OutcomeTrace = {
  runId: string; outcome: 'success' | 'failure' | 'partial' | 'unknown';
  verificationRefs: readonly Witness[]; userFeedbackRefs: readonly Witness[];
};

// Inputs are the bus-authorized trace rows for one learner. No parallel ledger
// is written. Missing telemetry and unfinished runs retain their unknowns.
export function projectExperience(run: RunTrace, actions: readonly ActionTrace[], outcomes: readonly OutcomeTrace[]): RunTrace & Experience<Witness, OutcomeTrace['outcome']> {
  const selected = actions.filter(action => action.runId === run.runId);
  const results = outcomes.filter(outcome => outcome.runId === run.runId);
  const dispositions = new Set(results.map(result => result.outcome));
  const start = Date.parse(instant(run.startedAt));
  const latencyMs = run.finishedAt === null ? null : Date.parse(instant(run.finishedAt)) - start;
  if (latencyMs !== null && latencyMs < 0 || run.tokenCost !== null && (!Number.isFinite(run.tokenCost) || run.tokenCost < 0))
    throw new Error('运行耗时或花费无效。');
  return {...run, actionRefs: selected.map(action => action.actionRef), observationRefs: selected.flatMap(action => action.observationRefs),
    outcome: dispositions.size === 1 ? results[0]!.outcome : 'unknown' as const,
    verificationRefs: results.flatMap(result => result.verificationRefs),
    userFeedbackRefs: results.flatMap(result => result.userFeedbackRefs), latencyMs};
}

type UndoTrace = {
  readonly skillId: string;
  readonly undoToken: string;
  readonly appliedAt: string;
  readonly rolledBackAt: string | null;
};

const undoReviewWindowMs = 14 * 86_400_000;

/** The host supplies authorized applications and rollback receipts from Experience. */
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
    prior.set(trace.undoToken, prior.get(trace.undoToken) === true || applied <= rolledBack && rolledBack <= now);
    bySkill.set(trace.skillId, prior);
  }

  const candidates = [];
  for (const [skillId, tokens] of bySkill) {
    const lastReview = reviewedAt.get(skillId);
    if (lastReview && Date.parse(instant(lastReview)) > cutoff) continue;
    const rolledBack = [...tokens.values()].filter(Boolean).length;
    if (rolledBack * 100 > tokens.size * 15)
      candidates.push({ skillId, field: 'when_not' as const, rolledBack, applied: tokens.size, asOf });
  }
  return candidates.sort((a, b) =>
    b.rolledBack * a.applied - a.rolledBack * b.applied || a.skillId.localeCompare(b.skillId))[0];
}

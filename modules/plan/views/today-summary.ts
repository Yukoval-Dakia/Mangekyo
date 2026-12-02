/**
 * ADR-0013 exemplar read-only View primitive for `@mangekyo/module-plan`.
 *
 * Pure projection over `planToday` output and candidate inputs:
 * - Zero database, network, environment, or write side effects.
 * - Single shared contract consumed by both the Today surface and Companion.
 */
import { planToday, type PlanCandidate, type TodayInput } from '../today.ts';

export type TodayPlanSnapshot = ReturnType<typeof planToday>;

export interface TodayCandidateSummary {
  readonly id: string;
  readonly title: string;
  readonly topic: string;
  readonly kind: PlanCandidate['kind'];
  readonly minutes: number;
  readonly reason: string;
  readonly evidenceCount: number;
  readonly why: readonly string[];
}

export interface TodayUnknownSummary {
  readonly candidateId: string;
  readonly topic: string;
  readonly reason: string;
  readonly needed: string;
}

export interface TodaySummaryView {
  readonly day: string;
  readonly campaign: TodayPlanSnapshot['campaign'];
  readonly resting: boolean;
  readonly budgetMinutes: number;
  readonly totalMinutes: number;
  readonly candidateCount: number;
  readonly shortlistCount: number;
  readonly scheduled: readonly TodayCandidateSummary[];
  readonly unknowns: readonly TodayUnknownSummary[];
  readonly unknownTopics: readonly string[];
  readonly conflictsCount: number;
}

/** Purely project scheduled candidates and uncertainty/unknown summaries from a planned day. */
export function projectTodaySummary(
  plan: TodayPlanSnapshot,
  candidates: readonly PlanCandidate[] = [],
): TodaySummaryView {
  const scheduled: TodayCandidateSummary[] = plan.items.map(({ candidate, why }) => ({
    id: candidate.id,
    title: candidate.title,
    topic: candidate.topic,
    kind: candidate.kind,
    minutes: candidate.minutes,
    reason: candidate.reason,
    evidenceCount: candidate.evidence.length,
    why: [...why],
  }));

  const seenCandidates = new Map<string, PlanCandidate>();
  for (const candidate of candidates) seenCandidates.set(candidate.id, candidate);
  for (const { candidate } of plan.items) {
    if (!seenCandidates.has(candidate.id)) seenCandidates.set(candidate.id, candidate);
  }

  const unknowns: TodayUnknownSummary[] = [];
  const unknownTopicSet = new Set<string>(plan.overview?.unknown ?? []);
  for (const candidate of seenCandidates.values()) {
    if (candidate.uncertainty?.kind === 'unknown') {
      unknowns.push({
        candidateId: candidate.id,
        topic: candidate.topic,
        reason: candidate.uncertainty.reason,
        needed: candidate.uncertainty.needed,
      });
      unknownTopicSet.add(candidate.topic);
    } else if (candidate.retention === undefined) {
      unknownTopicSet.add(candidate.topic);
    }
  }

  return {
    day: plan.day,
    campaign: plan.campaign,
    resting: plan.resting,
    budgetMinutes: plan.budgetMinutes,
    totalMinutes: plan.totalMinutes,
    candidateCount: seenCandidates.size,
    shortlistCount: plan.shortlist.length,
    scheduled,
    unknowns,
    unknownTopics: [...unknownTopicSet],
    conflictsCount: plan.conflicts.length,
  };
}

/** Convenience pure View entrypoint: plan and project today's candidate & unknown summary in one pass. */
export function summarizeTodayPlan(input: TodayInput): TodaySummaryView {
  return projectTodaySummary(planToday(input), input.candidates);
}

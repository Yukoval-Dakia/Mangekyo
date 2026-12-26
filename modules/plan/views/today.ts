import type { CanonicalEvidenceSliceV1 } from '@mangekyo/kernel';
import type { planToday } from '../derivers/today/schedule.ts';
import type { CurriculumTrack } from './asymmetric-recipe.ts';
import { applyCampaignPhaseGate } from './campaign-arc.ts';
import type { ExamScoreObservation, FrozenExamForecast } from './exam-forecast.ts';
import type { FirstWeekArc } from './first-week-arc.ts';
import type { FreshMaterialSummary } from './fresh-materials.ts';
import type { PlanGoal } from './goal-values.ts';
import type { PendingCorrectionSummary } from './pending-corrections.ts';
import type { PracticeEvidence } from './practice-value.ts';
import type { RollingLoadProjection } from './rolling-load.ts';
import { isProtectedToday, type PlanRule } from './rules.ts';
import { applyRoamMode, isRoamModeActive } from './school-copilot.ts';
import { applySchoolPulseRelief } from './school-pulse.ts';
import { dayDistance } from './validation.ts';
import type { StrategicAlignmentSnapshot } from './strategic-alignment.ts';
import { filterCandidatesByC5Refusals, type TodayC5Signals } from './today-c5-signals.ts';
import { applyMicroFilter, type TodayHostView } from './today-extras.ts';
import { applyTriageToCandidates } from './triage-policy.ts';
import { oneOf } from '../facts/common/fields.ts';

export { isFirstHourMaterial, projectFreshMaterialCandidates } from './fresh-materials.ts';
export { projectGraphAndBankCandidates } from './graph-candidates.ts';
export { projectPendingCorrectionCandidates } from './pending-corrections.ts';
export const planTodayDeriver = 'plan/today';
type CandidateUncertainty =
  | { readonly kind: 'interval'; readonly low: number; readonly high: number }
  | { readonly kind: 'unknown'; readonly reason: string; readonly needed: string };

export type PlanCandidate = {
  id: string; title: string; topic: string;
  kind: 'review' | 'probe' | 'counterexample' | 'exam' | 'recovery' | 'lesson';
  minutes: number; durationBasis: string; input: 'tap' | 'voice' | 'write';
  open: { kind: 'activity' | 'pack' | 'material' | 'vocab'; id: string; rev: number } | null;
  reason: string; evidence: readonly string[]; delayImpact: string;
  goalId?: string; conceptIds?: readonly string[]; disciplineIds?: readonly string[];
  retention?: number; information?: number; uncertainty?: CandidateUncertainty;
  excludedFromProbePool?: boolean; highConfidenceWrong?: boolean; refused?: boolean;
  state?: 'in-progress' | 'completed'; date?: string; draftRef?: string;
  returnProbeResult?: 'correct' | 'incorrect' | 'unknown';
  pendingCorrection?: PendingCorrectionSummary; freshMaterial?: FreshMaterialSummary;
  firstCut?: { readonly href: string };
  examPrep?: { kind: 'archetype'; coveredQuestionCount: number } | { kind: 'first-aid' | 'timed' };
  compression?: { coveredPrereqCount: number; badgeLabel: string; motifConceptId: string };
  focus?: 'strategy_selection';
  linkedQuestionCount?: number;
};

const durations = ['3min', '5min', '15min', '30min+', '45min+'] as const;
export type TodayDuration = (typeof durations)[number];
export type TodayPlan = ReturnType<typeof planToday>;
export type TodayInput = {
  practice?: Readonly<Record<string, PracticeEvidence>>;
  now: string; timeZone: string; constraints: CanonicalEvidenceSliceV1['constraints']; candidates: readonly PlanCandidate[];
  goal?: PlanGoal; rules?: readonly PlanRule[];
  lastOpenedAt?: string; mode?: 'one-hand' | 'voice' | 'any'; duration?: TodayDuration; reducedPressure?: boolean;
  rollingLoad?: RollingLoadProjection | null;
  examPocketTopics?: readonly string[];
  contentOrder?: readonly string[]; includeBuiltinPacks?: boolean; frozenExamForecast?: FrozenExamForecast;
  examScore?: ExamScoreObservation; lastCompletedByTrack?: Readonly<Partial<Record<CurriculumTrack, string>>>;
  explicitProbeOptIn?: boolean; c5Signals?: TodayC5Signals; roamMode?: boolean; firstWeekArc?: FirstWeekArc;
};

export function todayDuration(value: string | null): { duration?: TodayDuration } {
  return value === null ? {} : { duration: oneOf(value, durations) };
}

type ExamSummaryBase = {
  readonly date: string; readonly title: string | null; readonly scope: readonly string[];
  readonly weights: readonly { readonly topic: string; readonly weight: number }[];
};
export type ProjectedExamMilestone = ExamSummaryBase & {
  readonly daysUntil: number; readonly maximumScore?: number; readonly status: 'upcoming' | 'today' | 'recent_past' | 'past';
};
export type TodayExamSchedule = {
  readonly next: (ExamSummaryBase & { readonly daysToExam: number }) | null;
  readonly recent: (ExamSummaryBase & { readonly daysSinceExam: number }) | null;
  readonly entries: readonly ProjectedExamMilestone[];
};

export function projectTodayCandidates(
  source: readonly PlanCandidate[], view: TodayHostView, rules: readonly PlanRule[], day: string, mode: string | null,
  signals: TodayC5Signals, alignment: Pick<StrategicAlignmentSnapshot, 'campaignArc' | 'triagePolicy' | 'schoolPulse'> | null,
) {
  if (signals.carePaused) return { candidates: [], roamMode: false };
  const roamMode = isRoamModeActive(rules, day, mode, signals).active;
  // 微时段先保留现场、当日锁定和有效热身。拒绝与战略减负仍然独立生效。
  const micro = applyMicroFilter(source, view, rules);
  const allowed = filterCandidatesByC5Refusals(micro, signals);
  const candidates = roamMode ? applyRoamMode(allowed, true, new Set(view.lockedActivityIds)).candidates : allowed;
  const locked = new Set(view.lockedActivityIds);
  const move = rules.findLast(r => r.kind === 'progress' && r.change);
  const moved = move?.kind === 'progress' && move.change;
  const pause = moved && dayDistance(moved.day, day) >= 0 && dayDistance(moved.day, day) < 10 ? moved.from : null;
  const oldChapter = alignment?.schoolPulse.jump?.from;
  const mapped = candidates.map(candidate => ({
    candidate, id: candidate.id, scopeId: candidate.open?.id ?? candidate.topic, kind: candidate.kind,
    chapterId: oldChapter && candidate.conceptIds?.includes(oldChapter) ? oldChapter : candidate.topic,
    locked: isProtectedToday(candidate, locked, day),
    isExtraDrill: !candidate.pendingCorrection && !candidate.examPrep &&
      (candidate.kind === 'probe' || candidate.kind === 'counterexample' || candidate.kind === 'review'),
    isNewBlindSpot: candidate.kind === 'probe' && candidate.uncertainty?.kind === 'unknown',
    ...(candidate.uncertainty?.kind === 'unknown' ? { masteryState: 'unknown' as const } : {}),
  })).filter(item => !pause || item.chapterId !== pause || item.locked || !item.isExtraDrill);
  if (!alignment) return { candidates: mapped.map(row => row.candidate), roamMode };
  const campaign = applyCampaignPhaseGate(mapped, alignment.campaignArc);
  const triage = applyTriageToCandidates(campaign.admitted, alignment.triagePolicy);
  const { kept } = applySchoolPulseRelief(triage.admitted, alignment.schoolPulse);
  return { candidates: kept.map(item => item.candidate), roamMode };
}

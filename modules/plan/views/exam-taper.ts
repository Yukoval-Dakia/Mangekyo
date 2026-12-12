import { matchesC5Refusal } from './today-c5-signals.ts';
import type { PlanRule } from './rules.ts';
import type { PlanCandidate } from './today.ts';

const stages = {
  steady: { stage: 'steady', newQuestions: 0, practice: 'old-gaps' },
  quiet: { stage: 'quiet', newQuestions: 0, practice: 'none' },
  exam_day: { stage: 'exam_day', newQuestions: 0, practice: 'none' },
} as const;

type ExamRule = Extract<PlanRule, { kind: 'exam' }>;
export type ExamTaperPolicy = (typeof stages)[keyof typeof stages] & {
  readonly date: string;
  readonly title: string | undefined;
  readonly scope: readonly string[];
};

export function orderedExams(rules: readonly PlanRule[]): ExamRule[] {
  return rules.filter(rule => rule.kind === 'exam').sort((a, b) => a.date.localeCompare(b.date));
}

export function deriveExamTaper(rules: readonly PlanRule[], day: string): ExamTaperPolicy | null {
  const exams = orderedExams(rules);
  return taperForExam(exams, exams.find(e => e.date >= day), day);
}

export function taperForExam(exams: readonly ExamRule[], exam: ExamRule | undefined, day: string): ExamTaperPolicy | null {
  if (!exam) return null;
  // Exam rules have a calendar date and no start time. T-72h and T-24h
  // begin at the learner's local midnight, including across offset changes.
  const days = (Date.parse(exam.date) - Date.parse(day)) / 86_400_000;
  const stage = days === 0 ? stages.exam_day : days === 1 ? stages.quiet : days <= 3 ? stages.steady : null;
  if (!stage) return null;
  const sameDay = exams.filter(rule => rule.date === exam.date);
  const scope = sameDay.every(rule => rule.scope.length) ? [...new Set(sameDay.flatMap(rule => rule.scope))] : [];
  return { ...stage, date: exam.date, title: sameDay.length === 1 ? exam.title : undefined, scope };
}

function eligible(policy: ExamTaperPolicy, candidate: PlanCandidate) {
  return !candidate.refused && !!candidate.evidence.length &&
    (!policy.scope.length || policy.scope.includes(candidate.topic));
}

export function permitsExamTaperSuggestion(policy: ExamTaperPolicy, candidate: PlanCandidate) {
  return policy.practice === 'old-gaps' && eligible(policy, candidate) && candidate.kind === 'review' &&
    (candidate.pendingCorrection !== undefined || candidate.examPrep?.kind === 'first-aid');
}

export function examTaperReviewTopics(policy: ExamTaperPolicy, candidates: readonly PlanCandidate[]) {
  const authorized = candidates.filter(candidate => eligible(policy, candidate));
  const uniqueTopics = (items: readonly PlanCandidate[]) => [...new Set(items.map(item => item.topic))].slice(0, 3);
  return {
    stableTopics: policy.stage === 'quiet'
      ? uniqueTopics(authorized.filter(candidate => (candidate.retention ?? 0) >= 0.7))
      : [],
    pocketTopics: policy.stage === 'exam_day'
      ? []
      : uniqueTopics(authorized.filter(candidate => candidate.pendingCorrection !== undefined)),
  };
}

export function stableExamAssetTopics(policy: ExamTaperPolicy, assets: readonly {
  readonly title: string;
  readonly subject?: string;
  readonly masteryLevel: string;
  readonly retrievability: number | null;
}[], refusedTopics: readonly string[] = []) {
  return [...new Set(assets.filter(asset => asset.masteryLevel === 'solid' &&
    !matchesC5Refusal({ title: asset.title, topic: asset.subject ?? '' }, refusedTopics) &&
    (asset.retrievability === null || asset.retrievability >= 0.7) &&
    (!policy.scope.length || policy.scope.includes(asset.title) || (asset.subject !== undefined && policy.scope.includes(asset.subject))))
    .map(asset => asset.title))].slice(0, 3);
}

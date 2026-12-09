import type { PlanRule } from './views/rules.ts';
import type { PlanCandidate } from './views/today.ts';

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

export function deriveExamTaper(rules: readonly PlanRule[], day: string): ExamTaperPolicy | null {
  const exam = rules
    .filter((rule): rule is ExamRule => rule.kind === 'exam' && rule.date >= day)
    .sort((a, b) => a.date.localeCompare(b.date) || (a.title ?? '').localeCompare(b.title ?? ''))[0];
  if (!exam) return null;
  // Exam rules have a calendar date and no start time. T-72h and T-24h
  // begin at the learner's local midnight, including across offset changes.
  const days = (Date.parse(exam.date) - Date.parse(day)) / 86_400_000;
  const stage = days === 0 ? stages.exam_day : days === 1 ? stages.quiet : days <= 3 ? stages.steady : null;
  if (!stage) return null;
  const scope = new Set<string>();
  const sameDay = rules.filter((rule): rule is ExamRule => rule.kind === 'exam' && rule.date === exam.date);
  if (sameDay.every(rule => rule.scope.length)) for (const rule of sameDay) {
    for (const topic of rule.scope) scope.add(topic);
  }
  return { ...stage, date: exam.date, title: sameDay.length === 1 ? exam.title : undefined, scope: [...scope] };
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
}[]) {
  return [...new Set(assets.filter(asset => asset.masteryLevel === 'solid' && (asset.retrievability === null || asset.retrievability >= 0.7) &&
    (!policy.scope.length || policy.scope.includes(asset.title) || (asset.subject !== undefined && policy.scope.includes(asset.subject))))
    .map(asset => asset.title))].slice(0, 3);
}

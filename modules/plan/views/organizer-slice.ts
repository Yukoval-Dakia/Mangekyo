import { examScopeTitle } from '@mangekyo/contracts';
import { deriveExamTaper, examTaperReviewTopics, stableExamAssetTopics, type ExamTaperPolicy } from './exam-taper.ts';
import type { GraphConceptCandidateSource } from './graph-candidates.ts';
import { packCandidates } from './offline-pack.ts';
import type { PlanRule } from './rules.ts';
import { matchesC5Refusal } from './today-c5-signals.ts';
import { reviewTopicLabels, type SteadyStateConcept } from './transfer-bridge.ts';
import type { TodayInput } from './today.ts';

export function mergePackCandidatesWithCompletion(completed: ReadonlySet<string | null>, day: string) {
  return packCandidates().map(c => completed.has(`${c.id}@${c.open?.rev}`) ? { ...c, state: 'completed' as const, date: day } : c);
}

export function mergeStableTopics(
  assets: readonly string[], topics: readonly string[], pocketTopics: readonly string[], concepts: readonly SteadyStateConcept[] = [],
) {
  const label = reviewTopicLabels(concepts);
  const excluded = new Set(pocketTopics.map(label));
  for (const concept of concepts) {
    if (concept.state !== 'observed' || concept.condition !== 'steady') excluded.add(label(concept));
  }
  const titles = [...assets, ...topics].map(label);
  return [...new Set(titles)].filter(title => title && !excluded.has(title)).slice(0, 3);
}

export const hasAnxiousSession = (rules: readonly PlanRule[], day: string, at: string) =>
  rules.some(r => r.kind === 'session' && r.condition === 'anxious' && r.date === day && r.expiresAt > at);

export function projectOfflineTopics(
  day: string, rules: readonly PlanRule[], graph: readonly GraphConceptCandidateSource[], refusedTopics: readonly string[],
  suppressedConceptTitles?: ReadonlySet<string>,
) {
  const refusals = [...refusedTopics, ...refusedTopics.map(examScopeTitle)];
  const allowed = (title: string) => !matchesC5Refusal({ title, topic: '' }, refusals);
  const weakTopics = graph.filter(c => allowed(c.title) && (c.retrievability === null || c.retrievability < 0.7))
    .sort((a, b) => (a.retrievability ?? 0.5) - (b.retrievability ?? 0.5)).slice(0, 6).map(c => ({ id: c.id, title: c.title }));
  const policy = deriveExamTaper(rules, day);
  const exam = policy && policy.stage !== 'exam_day'
    ? { policy, fallback: policy.scope.filter(title => allowed(title) && !suppressedConceptTitles?.has(title)).slice(0, 3) }
    : null;
  return { weakTopics, exam };
}

export function projectOfflineExamTopics(
  { policy, fallback }: { policy: ExamTaperPolicy; fallback: readonly string[] },
  graph: readonly GraphConceptCandidateSource[], refusedTopics: readonly string[],
  gathered?: {
    input: Pick<TodayInput, 'candidates' | 'examPocketTopics'>; stableExamTopics: readonly string[];
    reviewConcepts?: readonly SteadyStateConcept[] | undefined;
  },
) {
  const topics = gathered && examTaperReviewTopics(policy, gathered.input.candidates, gathered.input.examPocketTopics);
  const pocketTopics = topics?.pocketTopics.length ? topics.pocketTopics : fallback;
  const assets = gathered?.stableExamTopics ?? (policy.stage === 'quiet' ? stableExamAssetTopics(policy, graph, refusedTopics) : []);
  return {
    pocketTopics,
    stableTopics: mergeStableTopics(assets, topics?.stableTopics ?? [], pocketTopics, gathered?.reviewConcepts),
  };
}

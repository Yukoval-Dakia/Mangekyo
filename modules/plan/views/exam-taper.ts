import { examScopeTitle } from '@mangekyo/contracts';
import { extractDiscipline } from '@mangekyo/module-content/views/knowledge-graph-overview';
import type { FlowGraphSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { asRecord, trimmedStr } from './validation.ts';
import { matchesC5Refusal, type TodayRefusalScope } from './today-c5-signals.ts';
import type { PlanRule } from './rules.ts';
import type { PlanCandidate } from './today.ts';
import { reviewTopicLabels, type SteadyStateConcept } from './transfer-bridge.ts';

/** 仅用本次获准的学科资产。旧建档的概念可能只有学科来源引用，没有 subject。 */
export function disciplineLookup(snap: FlowGraphSnapshot, allowed?: (id: string) => boolean) {
  const titles = new Map<string, string>();
  const aliases = new Map<string, { title: string | null; ids: Set<string> }>();
  const sourceIds = new Set<string>();
  for (const fact of snap.factsById.values()) {
    if (allowed && !allowed(fact.id)) continue;
    const data = asRecord(fact.data);
    if (data.kind !== 'discipline' || (fact.type !== 'content.asset' && fact.type !== 'activity.workspaceEntry')) continue;
    const title = examScopeTitle(trimmedStr(data.title));
    if (!title) continue;
    titles.set(fact.id, title);
    for (const value of [fact.id, data.key, data.slug, extractDiscipline(data)]) {
      const key = trimmedStr(value).toLowerCase();
      if (!key) continue;
      const alias = aliases.get(key) ?? { title, ids: new Set<string>() };
      if (alias.title !== title) alias.title = null;
      alias.ids.add(fact.id);
      aliases.set(key, alias);
    }
  }
  // 别名冲突也参与归科判断，重放时需复核所有命中的来源。
  function resolve(value: string) {
    const alias = aliases.get(value.trim().toLowerCase());
    if (alias) for (const id of alias.ids) sourceIds.add(id);
    return alias?.title ?? examScopeTitle(value);
  }
  function directSubject(id: string) {
    const data = asRecord(snap.factsById.get(id)?.data);
    return extractDiscipline(data) ?? trimmedStr(asRecord(data.scope).subject);
  }
  function upstreamSubjects(id: string) {
    const names = new Set<string>();
    for (const link of snap.upstreamById.get(id) ?? []) {
      const title = titles.get(link.targetId);
      if (!title) continue;
      sourceIds.add(link.targetId);
      if (link.edgeFactId) sourceIds.add(link.edgeFactId);
      names.add(title);
    }
    return names;
  }
  function subject(id: string, fallback?: string) {
    if (allowed && !allowed(id)) return;
    const direct = directSubject(id) || fallback;
    if (direct) return resolve(direct);
    const names = upstreamSubjects(id);
    return names.size === 1 ? [...names][0] : undefined;
  }
  // 展示优先使用直接学科。拒绝检查必须覆盖所有来源，即使已知直接学科。
  function refusalSubjects(id: string, fallback?: string) {
    if (allowed && !allowed(id)) return new Set<string>();
    const names = upstreamSubjects(id);
    const direct = directSubject(id);
    if (direct) names.add(resolve(direct));
    if (fallback) names.add(resolve(fallback));
    return names;
  }
  function refusalDisciplineIds(id: string, fallback?: string) {
    if (allowed && !allowed(id)) return new Set<string>();
    const ids = new Set<string>();
    if (titles.has(id)) {
      ids.add(id);
      sourceIds.add(id);
    }
    for (const link of snap.upstreamById.get(id) ?? []) {
      if (!titles.has(link.targetId)) continue;
      ids.add(link.targetId);
      sourceIds.add(link.targetId);
      if (link.edgeFactId) sourceIds.add(link.edgeFactId);
    }
    for (const value of [directSubject(id), fallback]) {
      const key = value ? trimmedStr(value).toLowerCase() : '';
      const canonical = value ? examScopeTitle(value).toLowerCase() : '';
      for (const lookupKey of new Set([key, canonical].filter(Boolean))) {
        const alias = aliases.get(lookupKey);
        if (alias) {
          for (const discId of alias.ids) {
            ids.add(discId);
            sourceIds.add(discId);
          }
        }
        for (const [discId, discTitle] of titles) {
          if (discTitle.toLowerCase() === lookupKey) {
            ids.add(discId);
            sourceIds.add(discId);
          }
        }
      }
    }
    return ids;
  }
  return { resolve, subject, refusalSubjects, refusalDisciplineIds, sourceIds };
}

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
  const scope = sameDay.every(rule => rule.scope.length)
    ? [...new Set(sameDay.flatMap(rule => rule.scope.map(examScopeTitle)))] : [];
  return { ...stage, date: exam.date, title: sameDay.length === 1 ? exam.title : undefined, scope };
}

function eligible(policy: ExamTaperPolicy, candidate: PlanCandidate) {
  return !candidate.refused && !!candidate.evidence.length && inScope(policy, candidate.topic);
}

export function permitsExamTaperSuggestion(policy: ExamTaperPolicy, candidate: PlanCandidate) {
  return policy.practice === 'old-gaps' && eligible(policy, candidate) && candidate.kind === 'review' &&
    (candidate.pendingCorrection !== undefined || candidate.examPrep?.kind === 'first-aid');
}

type ExamAttempt = {
  readonly submission: { readonly id: string; readonly rev: number };
  readonly itemId?: string;
  readonly conceptId: string;
  readonly outcome: string;
  readonly exposure: string;
};

function inScope(policy: ExamTaperPolicy, title: string, subject?: string) {
  if (!policy.scope.length) return true;
  const topic = examScopeTitle(title);
  const discipline = subject && examScopeTitle(subject);
  return policy.scope.some(value => {
    const key = examScopeTitle(value);
    return key === topic || key === discipline;
  });
}

/** Only labels from the authorized graph and unresolved items, independent of today's time or input limits. */
export function projectExamReview(
  policy: ExamTaperPolicy, candidates: readonly PlanCandidate[], refused: TodayRefusalScope | readonly string[],
  graph: readonly SteadyStateConcept[], attempts: readonly ExamAttempt[],
) {
  const concepts = graph.filter(({ conceptId, title, subject, disciplineIds }) =>
    inScope(policy, title, subject) &&
    !matchesC5Refusal({ id: conceptId, conceptId, ...(disciplineIds ? { disciplineIds } : {}) }, refused));
  const label = reviewTopicLabels(concepts);
  const titles = new Map(concepts.map(c => [c.conceptId, label(c)]));
  const byAttempt = Map.groupBy(attempts, row => row.submission.id);
  const pending = candidates.flatMap(candidate => {
    const correction = candidate.pendingCorrection;
    if (!correction || candidate.refused || !candidate.evidence.length) return [];
    if (matchesC5Refusal(candidate, refused)) return [];
    const targets = correction.itemAttempts ??
      correction.itemIds.map(itemId => ({ itemId, attemptId: correction.attemptId, attemptRev: correction.attemptRev }));
    const linked = targets.flatMap(target => (byAttempt.get(target.attemptId) ?? []).filter(row =>
      row.submission.rev === target.attemptRev && row.itemId === target.itemId &&
      row.exposure === 'independent' && (row.outcome === 'partial' || row.outcome === 'incorrect')));
    const labels = linked.length ? linked.flatMap(({ conceptId }) => {
      const topic = titles.get(conceptId);
      return topic ? [{ topic, conceptId }] : [];
    }) : inScope(policy, candidate.topic) ? [{ topic: examScopeTitle(candidate.topic), conceptId: null }] : [];
    return labels.map(row => ({ ...row, topic: row.topic.trim(), paperId: candidate.open?.id }));
  });
  const shaky = concepts.filter(c => c.state === 'observed' && c.condition === 'shaky')
    .map(c => ({ topic: label(c), conceptId: c.conceptId }));
  const ordered = [...pending, ...shaky].filter(row => row.topic);
  const picks = policy.stage === 'exam_day' ? [] : ordered.filter((row, i) =>
    ordered.findIndex(other => other.topic === row.topic) === i).slice(0, 3);
  const pocketTopics = picks.map(row => row.topic);
  const pendingPaperIds = new Set(pending.flatMap(({ topic, paperId }) => paperId && pocketTopics.includes(topic) ? [paperId] : []));
  return { concepts, pocketTopics, pocketConceptIds: picks.map(row => row.conceptId), pendingPaperIds };
}

export function examTaperReviewTopics(
  policy: ExamTaperPolicy, candidates: readonly PlanCandidate[], pocketTopics?: readonly string[],
) {
  const authorized = candidates.filter(candidate => eligible(policy, candidate));
  const uniqueTopics = (items: readonly PlanCandidate[]) => [...new Set(items.map(item => examScopeTitle(item.topic)))].slice(0, 3);
  return {
    stableTopics: policy.stage === 'quiet'
      ? uniqueTopics(authorized.filter(candidate => (candidate.retention ?? 0) >= 0.7))
      : [],
    pocketTopics: policy.stage === 'exam_day'
      ? []
      : pocketTopics ?? uniqueTopics(authorized.filter(candidate => candidate.pendingCorrection !== undefined)),
  };
}

export function stableExamAssetTopics(
  policy: ExamTaperPolicy, assets: readonly SteadyStateConcept[], refused: TodayRefusalScope | readonly string[] = [],
) {
  const visible = assets.filter(asset => inScope(policy, asset.title, asset.subject) && !matchesC5Refusal(
    {
      id: asset.conceptId, conceptId: asset.conceptId,
      ...(asset.disciplineIds ? { disciplineIds: asset.disciplineIds } : {}),
    },
    refused,
  ));
  return [...new Set(visible.filter(asset => asset.state === 'observed' && asset.condition === 'steady')
    .map(reviewTopicLabels(visible)))];
}

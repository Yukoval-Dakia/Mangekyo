import type { CompressionMotifSelection } from './fire-compression.ts';
import type { PlanRule } from './rules.ts';
import type { PlanCandidate } from './today.ts';

export type GraphConceptCandidateSource = {
  readonly id: string;
  readonly rev: number;
  readonly title: string;
  readonly subject?: string;
  readonly semesterTag?: string;
  readonly masteryLevel: 'unknown' | 'fragile' | 'developing' | 'solid';
  readonly retrievability: number | null;
  readonly errorStageCount: number;
  readonly remediated?: boolean;
  readonly linkedQuestionCount: number;
  readonly linkedAttemptCount: number;
  readonly goalId?: string;
};

const MASTERY_SCORE: Readonly<Record<GraphConceptCandidateSource['masteryLevel'], number>> = {
  fragile: 90, unknown: 65, developing: 45, solid: 10,
};
const norm = (value: string) => value.normalize('NFKC').toLowerCase().trim();
const matchesAny = (haystacks: readonly string[], term: string) => haystacks.some(h => h.includes(term) || term.includes(h));

function conceptPractice({ title, masteryLevel, errorStageCount, linkedQuestionCount, remediated }: GraphConceptCandidateSource) {
  if (remediated && !errorStageCount) return {
    weak: false, kind: 'review' as const, title: `巩固练习：${title}`,
    reason: linkedQuestionCount > 0 ? '这里有过订正记录，可以再练一次' : '这里有过订正记录，可以回顾一下',
  };
  const weak = errorStageCount > 0 || masteryLevel === 'fragile';
  if (weak) return {
    weak, kind: 'review' as const, title: `巩固薄弱概念：${title}`,
    reason: errorStageCount > 0 ? `还有 ${errorStageCount} 处易错点待巩固` : '这部分最近容易出错',
  };
  if (masteryLevel === 'unknown') return {
    weak, kind: 'probe' as const, title: `摸底自测：${title}（${Math.min(5, linkedQuestionCount)} 题）`,
    reason: '还没摸过底，先测一测更稳妥',
  };
  return { weak, kind: 'review' as const, title: `进阶巩固：${title}`, reason: '' };
}

/** Project concepts, linked questions, mastery, errors and exam scope into today’s plan candidates. */
export function projectGraphAndBankCandidates(
  sources: readonly GraphConceptCandidateSource[],
  rules: readonly PlanRule[],
  options?: { readonly limit?: number; readonly motifConceptId?: string },
): PlanCandidate[] {
  const scopeSet = new Set<string>();
  const weightByTerm = new Map<string, number>();
  const currentTopics = new Set<string>();
  let recovery = false;
  for (const rule of rules) {
    if (rule.kind === 'campaign') recovery = rule.campaign === 'recovery';
    if (rule.kind === 'progress' && rule.stage === 'current') currentTopics.add(norm(rule.topic));
    if (rule.kind !== 'exam') continue;
    for (const topic of rule.scope) scopeSet.add(norm(topic));
    for (const { topic, weight } of rule.weights) {
      const key = norm(topic);
      weightByTerm.set(key, Math.max(weightByTerm.get(key) ?? 0, weight));
    }
  }
  const scopeTerms = [...scopeSet].filter(Boolean).map(term => ({ term, weight: weightByTerm.get(term) ?? 10 }));
  const currentList = [...currentTopics].filter(Boolean);

  const ranked = sources
    .filter(s => s.title.trim().length > 0)
    .map(source => {
      const haystacks = [source.title, source.subject ?? ''].map(norm).filter(Boolean);
      let examWeight: number | null = null;
      for (const { term, weight } of scopeTerms) {
        if (matchesAny(haystacks, term)) examWeight = Math.max(examWeight ?? 0, weight);
      }
      const inProgress = currentList.some(term => matchesAny(haystacks, term));
      const retention = source.retrievability ?? 1;
      const priority = MASTERY_SCORE[source.masteryLevel]
        + Math.min(40, source.errorStageCount * 20)
        + (examWeight !== null ? 25 + Math.min(35, examWeight) : 0)
        + (inProgress ? 18 : 0)
        + (source.linkedQuestionCount > 0 ? 15 : 0)
        + (retention < 0.65 ? Math.round((0.65 - retention) * 40) : 0);
      const motif = source.id === options?.motifConceptId;
      return { source, inExam: examWeight !== null, inProgress, priority, motif };
    })
    .filter(({ source, inExam, inProgress, motif }) =>
      motif || source.masteryLevel !== 'solid' || source.errorStageCount > 0 || inExam || inProgress)
    .sort((a, b) => Number(b.motif) - Number(a.motif) || b.priority - a.priority || a.source.id.localeCompare(b.source.id))
    .slice(0, options?.limit ?? 6);

  return ranked.map(({ source, inExam, inProgress }) => {
    const practice = conceptPractice(source);
    const count = source.linkedQuestionCount;
    const hasQuestions = count > 0;
    const minutes = recovery ? 5 : Math.min(12, Math.max(6, (hasQuestions ? count : 0) * 3));
    const reasonBits = [
      practice.reason,
      inExam ? '在考试范围内' : '',
      inProgress ? '属于当前推进主题' : '',
      hasQuestions ? `题库已关联 ${count} 道题可直接开练` : '',
    ].filter(Boolean);
    const ref = `concept:${source.id}@${source.rev}`;
    return {
      id: ref,
      title: count === 0 ? `了解概念：${source.title}` : practice.title,
      topic: source.subject ? `${source.subject} · ${source.title}` : source.title,
      kind: recovery ? 'recovery' : practice.kind,
      minutes,
      durationBasis: hasQuestions
        ? `关联 ${count} 道题，按 ${minutes} 分钟集中摸底/巩固估算。`
        : `按 ${minutes} 分钟梳理这个概念。`,
      input: 'tap',
      open: { kind: 'activity', id: source.id, rev: source.rev },
      reason: reasonBits.join('，') || '来自知识图谱与学习档案的待巩固概念。',
      evidence: [ref],
      delayImpact: source.remediated ? '晚些再练，也可以看看订正后是否还记得。' : practice.weak
        ? '推迟后该薄弱概念的错因会继续影响后续关联题型与综合卷表现。'
        : '推迟后该概念仍缺少独立作答证据，后续计划难以精准分配复习权重。',
      ...(source.goalId ? { goalId: source.goalId } : {}),
      ...(source.retrievability !== null ? { retention: source.retrievability } : {}),
      linkedQuestionCount: Math.max(0, Math.floor(count)),
    };
  });
}

export function annotateCompressionMotif(
  candidates: readonly PlanCandidate[],
  selection: Pick<CompressionMotifSelection, 'motifConceptId' | 'coveredCount' | 'badgeLabel'> | null,
): readonly PlanCandidate[] {
  if (!selection) return candidates;
  const { motifConceptId, badgeLabel, coveredCount } = selection;
  return candidates.map(candidate => {
    if (candidate.open?.kind !== 'activity' || candidate.open.id !== motifConceptId) return candidate;
    return {
      ...candidate,
      title: `${badgeLabel}：${candidate.topic}`,
      minutes: Math.min(candidate.minutes, 8),
      durationBasis: '只练一道综合题，先温习相关的基础点。',
      compression: { motifConceptId, badgeLabel, coveredPrereqCount: coveredCount },
    };
  });
}

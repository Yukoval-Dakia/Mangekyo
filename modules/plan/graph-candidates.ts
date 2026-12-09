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
  readonly linkedQuestionCount: number;
  readonly linkedAttemptCount: number;
  readonly goalId?: string;
};

const MASTERY_SCORE: Readonly<Record<GraphConceptCandidateSource['masteryLevel'], number>> = {
  fragile: 90, unknown: 65, developing: 45, solid: 10,
};
const norm = (value: string) => value.normalize('NFKC').toLowerCase().trim();
const matchesAny = (haystacks: readonly string[], term: string) => haystacks.some(h => h.includes(term) || term.includes(h));

/** Project knowledge-graph concepts, linked bank questions, mastery/error signals, and exam scope rules into `/today` `PlanCandidate` entries. */
export function projectGraphAndBankCandidates(
  sources: readonly GraphConceptCandidateSource[],
  rules: readonly PlanRule[],
  options?: { readonly limit?: number },
): PlanCandidate[] {
  const scopeSet = new Set<string>();
  const weightByTerm = new Map<string, number>();
  const currentTopics = new Set<string>();
  let recovery = false;
  for (const rule of rules) {
    if (rule.kind === 'exam') {
      for (const topic of rule.scope) if (norm(topic)) scopeSet.add(norm(topic));
      for (const w of rule.weights) {
        const key = norm(w.topic);
        if (key) weightByTerm.set(key, Math.max(weightByTerm.get(key) ?? 0, w.weight));
      }
    } else if (rule.kind === 'progress' && rule.stage === 'current') {
      if (norm(rule.topic)) currentTopics.add(norm(rule.topic));
    } else if (rule.kind === 'campaign') {
      recovery = rule.campaign === 'recovery';
    }
  }
  const scopeTerms = [...scopeSet];
  const currentList = [...currentTopics];

  const ranked = sources
    .filter(s => s.title.trim().length > 0)
    .map(source => {
      const haystacks = [source.title, source.subject ?? ''].map(norm).filter(Boolean);
      let inExam = false;
      let weight = 0;
      for (const term of scopeTerms) {
        if (matchesAny(haystacks, term)) {
          inExam = true;
          weight = Math.max(weight, weightByTerm.get(term) ?? 10);
        }
      }
      const inProgress = currentList.some(term => matchesAny(haystacks, term));
      const priority = MASTERY_SCORE[source.masteryLevel]
        + Math.min(40, source.errorStageCount * 20)
        + (inExam ? 25 + Math.min(35, weight) : 0)
        + (inProgress ? 18 : 0)
        + (source.linkedQuestionCount > 0 ? 15 : 0)
        + (source.retrievability !== null && source.retrievability < 0.65 ? Math.round((0.65 - source.retrievability) * 40) : 0);
      return { source, inExam, inProgress, priority };
    })
    .filter(({ source, inExam, inProgress }) => source.masteryLevel !== 'solid' || source.errorStageCount > 0 || inExam || inProgress)
    .sort((a, b) => b.priority - a.priority || a.source.id.localeCompare(b.source.id))
    .slice(0, options?.limit ?? 6);

  return ranked.map(({ source, inExam, inProgress }) => {
    const isWeak = source.masteryLevel === 'fragile' || source.errorStageCount > 0;
    const isUnknown = source.masteryLevel === 'unknown';
    const minutes = recovery ? 5 : source.linkedQuestionCount > 0 ? Math.min(12, Math.max(6, source.linkedQuestionCount * 3)) : 6;
    const reasonBits = [
      source.errorStageCount > 0 ? `存在 ${source.errorStageCount} 条未闭环错因`
        : source.masteryLevel === 'fragile' ? '这部分最近容易出错'
        : isUnknown ? '还没摸过底，先测一测更稳妥' : '',
      inExam ? '在考试范围内' : '',
      inProgress ? '属于当前推进主题' : '',
      source.linkedQuestionCount > 0 ? `题库已关联 ${source.linkedQuestionCount} 道题可直接开练` : '',
    ].filter(Boolean);
    const ref = `concept:${source.id}@${source.rev}`;
    return {
      id: ref,
      title: source.linkedQuestionCount === 0 ? `了解概念：${source.title}`
        : isWeak ? `巩固薄弱概念：${source.title}`
        : isUnknown ? `摸底自测：${source.title}（${Math.min(5, source.linkedQuestionCount)} 题）`
        : `进阶巩固：${source.title}`,
      topic: source.subject ? `${source.subject} · ${source.title}` : source.title,
      kind: recovery ? 'recovery' : isWeak ? 'review' : isUnknown ? 'probe' : 'review',
      minutes,
      durationBasis: source.linkedQuestionCount > 0
        ? `关联 ${source.linkedQuestionCount} 道题，按 ${minutes} 分钟集中摸底/巩固估算。`
        : `按 ${minutes} 分钟梳理这个概念。`,
      input: 'tap',
      open: { kind: 'activity', id: source.id, rev: source.rev },
      reason: reasonBits.join('，') || '来自知识图谱与学习档案的待巩固概念。',
      evidence: [ref],
      delayImpact: isWeak
        ? '推迟后该薄弱概念的错因会继续影响后续关联题型与综合卷表现。'
        : '推迟后该概念仍缺少独立作答证据，后续计划难以精准分配复习权重。',
      ...(source.goalId ? { goalId: source.goalId } : {}),
      ...(source.retrievability !== null ? { retention: source.retrievability } : {}),
      linkedQuestionCount: Math.max(0, Math.floor(source.linkedQuestionCount)),
    };
  });
}

/** MAN-124：若断档回归命中 FIRe 压缩母题，则给对应概念候选挂上「省力清盘」压缩标签（重命名标题为先导条）。 */
export function annotateCompressionMotif(
  candidates: readonly PlanCandidate[],
  selection: { readonly motifConceptId: string; readonly coveredCount: number; readonly badgeLabel: string } | null,
): readonly PlanCandidate[] {
  if (!selection) return candidates;
  return candidates.map(c => {
    if (c.open?.kind !== 'activity' || c.open.id !== selection.motifConceptId) return c;
    return {
      ...c,
      minutes: Math.min(c.minutes, 8),
      title: `${selection.badgeLabel}：${c.title}`,
      compression: {
        coveredPrereqCount: selection.coveredCount,
        badgeLabel: selection.badgeLabel,
        motifConceptId: selection.motifConceptId,
      },
    };
  });
}

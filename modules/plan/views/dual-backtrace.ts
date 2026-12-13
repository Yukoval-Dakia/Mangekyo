import type { DualBacktraceEntryWire, DualBacktraceResultWire, FactId, Revision } from '@mangekyo/kernel';
import { addSetValue, compareText, purposeAllowed } from '@mangekyo/module-content/views/content-guard';

export type DualBacktraceHelpExposure = 'none' | 'unexposed' | 'hint' | 'solution_seen' | 'worked_example' | 'assisted' | 'unknown';
export type DualBacktraceIndependentHelpExposure = 'none' | 'unexposed';
export type DualBacktraceAttemptInput = {
  readonly attemptId: FactId; readonly attemptRev?: Revision; readonly questionId: FactId; readonly questionRev?: Revision;
  readonly paperId?: FactId; readonly itemId?: string; readonly materialId?: FactId;
  readonly questionTitle?: string; readonly questionPrompt?: string;
  readonly verdict: 'correct' | 'partial' | 'incorrect'; readonly helpExposure: DualBacktraceHelpExposure;
  readonly independent?: boolean; readonly errorStage?: string | null; readonly errorSummary?: string | null;
  readonly rebutted?: boolean;
  readonly learnerAnswer?: string; readonly learnerQuote?: string; readonly durationMs?: number; readonly submittedAt?: string;
  readonly chapterId?: FactId; readonly chapterTitle?: string; readonly textbookPageId?: FactId;
  readonly conceptIds?: readonly FactId[]; readonly archetypeIds?: readonly FactId[];
  readonly sourceImageRef?: string; readonly purpose?: readonly string[]; readonly retracted?: boolean;
};
export type DualBacktraceEdgeInput = {
  readonly kind: 'targets_concept' | 'variant_of' | 'instance_of' | 'canonical_archetype' | 'maps_to_chapter' | 'explains';
  readonly fromId: FactId; readonly toId: FactId; readonly retracted?: boolean;
};
export type DualBacktraceTarget = {
  readonly questionId?: FactId; readonly conceptIds?: readonly FactId[]; readonly archetypeIds?: readonly FactId[];
  readonly paperId?: FactId; readonly itemId?: string; readonly materialId?: FactId;
  readonly errorStage?: string | null; readonly chapterId?: FactId; readonly excludeAttemptId?: FactId;
};
export type DualBacktraceMistakeMatchBasis = 'error_stage' | 'concept' | 'archetype' | 'variant_family' | 'same_question';
export type DualBacktraceSuccessMatchBasis = 'concept' | 'archetype' | 'variant_family' | 'same_question';
export type DualBacktraceEvidence<Help extends DualBacktraceHelpExposure = DualBacktraceHelpExposure> = {
  readonly attemptId: FactId; readonly attemptRev?: Revision; readonly questionId: FactId; readonly questionRev?: Revision;
  readonly paperId?: FactId; readonly itemId?: string; readonly materialId?: FactId;
  readonly questionTitle?: string; readonly learnerAnswer?: string; readonly learnerQuote?: string; readonly helpExposure: Help;
  readonly submittedAt?: string; readonly durationMs?: number; readonly chapterId?: FactId; readonly chapterTitle?: string;
  readonly textbookPageId?: FactId; readonly sourceImageRef?: string; readonly provenance: 'learner_evidence';
  readonly rebutted?: boolean;
};
type DualBacktraceInferenceWire = Omit<DualBacktraceEntryWire['inference'], 'matchBasis'>;
export type DualBacktraceMistakeStrength = 'same_cause' | 'similar_clue';
export type DualBacktraceSimilarMistake = Omit<DualBacktraceEntryWire, 'evidence' | 'inference'> & {
  readonly evidence: DualBacktraceEvidence<DualBacktraceHelpExposure>;
  readonly inference: DualBacktraceInferenceWire & {
    readonly errorStage: string | null; readonly mechanismSummary: string;
    readonly matchBasis: readonly DualBacktraceMistakeMatchBasis[]; readonly matchStrength?: DualBacktraceMistakeStrength;
  };
};
export type DualBacktraceIndependentSuccess = Omit<DualBacktraceEntryWire, 'evidence' | 'inference'> & {
  readonly evidence: DualBacktraceEvidence<DualBacktraceIndependentHelpExposure>;
  readonly inference: DualBacktraceInferenceWire & { readonly transferBridge: string; readonly matchBasis: readonly DualBacktraceSuccessMatchBasis[] };
};
export type BuildDualBacktraceInput = {
  readonly target: DualBacktraceTarget; readonly attempts: readonly DualBacktraceAttemptInput[];
  readonly edges?: readonly DualBacktraceEdgeInput[]; readonly revokedIds?: ReadonlySet<string>;
  readonly requiredPurpose?: string; readonly allowSameQuestionSuccess?: boolean; readonly limit?: number;
};
export type DualBacktraceResult = Omit<DualBacktraceResultWire, 'target' | 'similarMistakes' | 'independentSuccesses'> & {
  readonly target: DualBacktraceTarget;
  readonly similarMistakes: readonly DualBacktraceSimilarMistake[];
  readonly independentSuccesses: readonly DualBacktraceIndependentSuccess[];
};

const STAGE_LABELS: Readonly<Record<string, string>> = {
  reading: '审题漏条件', modeling: '概念模型错误', strategy: '思路卡壳', execution: '计算或执行失误', expression: '表达规范丢分',
};
const BASIS_LABELS: Readonly<Record<DualBacktraceMistakeMatchBasis, string>> = {
  error_stage: '同错步机理', archetype: '同母题', variant_family: '同变式族', concept: '同概念', same_question: '同题',
};
const BASIS_WEIGHTS: Readonly<Record<DualBacktraceMistakeMatchBasis, number>> = {
  error_stage: 4, archetype: 3, variant_family: 3, concept: 2, same_question: 2,
};

const normalizeStage = (stage: string | null | undefined): string | null => stage?.trim() || null;
const scoreBasis = (basis: readonly DualBacktraceMistakeMatchBasis[]) => basis.reduce((s, item) => s + BASIS_WEIGHTS[item], 0);

function compareSubmittedAtDesc(left: string | undefined, right: string | undefined): number {
  if (left === right) return 0;
  if (left === undefined) return 1;
  if (right === undefined) return -1;
  const lMs = Date.parse(left);
  const rMs = Date.parse(right);
  return Number.isFinite(lMs) && Number.isFinite(rMs) && lMs !== rMs ? rMs - lMs : compareText(right, left);
}

function buildEvidence<Help extends DualBacktraceHelpExposure>(
  attempt: DualBacktraceAttemptInput, helpExposure: Help, chapterId: FactId | undefined, revokedIds: ReadonlySet<string> | undefined,
): DualBacktraceEvidence<Help> {
  return {
    attemptId: attempt.attemptId, questionId: attempt.questionId, helpExposure, provenance: 'learner_evidence',
    ...(attempt.attemptRev !== undefined ? { attemptRev: attempt.attemptRev } : {}),
    ...(attempt.questionRev !== undefined ? { questionRev: attempt.questionRev } : {}),
    ...(attempt.paperId !== undefined ? { paperId: attempt.paperId } : {}),
    ...(attempt.itemId !== undefined ? { itemId: attempt.itemId } : {}),
    ...(attempt.materialId !== undefined && !revokedIds?.has(attempt.materialId) ? { materialId: attempt.materialId } : {}),
    ...(attempt.rebutted && { rebutted: true }),
    ...(attempt.questionTitle !== undefined ? { questionTitle: attempt.questionTitle } : {}),
    ...(attempt.learnerAnswer !== undefined ? { learnerAnswer: attempt.learnerAnswer } : {}),
    ...(attempt.learnerQuote !== undefined ? { learnerQuote: attempt.learnerQuote } : {}),
    ...(attempt.submittedAt !== undefined ? { submittedAt: attempt.submittedAt } : {}),
    ...(attempt.durationMs !== undefined ? { durationMs: attempt.durationMs } : {}),
    ...(chapterId !== undefined ? { chapterId } : {}),
    ...(chapterId !== undefined && chapterId === attempt.chapterId && attempt.chapterTitle !== undefined
      ? { chapterTitle: attempt.chapterTitle } : {}),
    ...(attempt.textbookPageId !== undefined && !revokedIds?.has(attempt.textbookPageId) ? { textbookPageId: attempt.textbookPageId } : {}),
    ...(attempt.sourceImageRef !== undefined && !revokedIds?.has(attempt.sourceImageRef) ? { sourceImageRef: attempt.sourceImageRef } : {}),
  };
}

function describeMechanism(errorStage: string | null, errorSummary: string | null | undefined, basis: readonly DualBacktraceMistakeMatchBasis[]) {
  const summary = errorSummary?.trim();
  const stageText = errorStage !== null ? (STAGE_LABELS[errorStage] ?? errorStage) : null;
  if (basis.length === 1 && basis[0] === 'error_stage') {
    const label = stageText ? `仅同错步「${stageText}」` : '仅同错步';
    return summary ? `相似线索（${label}，非同知识点/母题）：${summary}` : `相似线索（${label}，非同知识点/母题，仅供参考）`;
  }
  if (summary) return stageText && !summary.includes(stageText) ? `${stageText}：${summary}` : summary;
  const matched = basis.map(item => BASIS_LABELS[item]).join('、');
  return stageText ? `基于${matched}匹配，历史曾在「${stageText}」阶段出现同类失误` : `基于${matched}匹配，历史曾出现相似失误`;
}

function compareRanked<T extends {
  readonly evidence: { readonly attemptId: FactId; readonly submittedAt?: string };
  readonly inference: { readonly crossChapter: boolean; readonly matchBasis: readonly DualBacktraceMistakeMatchBasis[] };
}>(a: T, b: T): number {
  return Number(b.inference.matchBasis.some(m => m !== 'error_stage')) - Number(a.inference.matchBasis.some(m => m !== 'error_stage')) ||
    Number(b.inference.crossChapter) - Number(a.inference.crossChapter) ||
    scoreBasis(b.inference.matchBasis) - scoreBasis(a.inference.matchBasis) ||
    b.inference.matchBasis.length - a.inference.matchBasis.length ||
    compareSubmittedAtDesc(a.evidence.submittedAt, b.evidence.submittedAt) ||
    compareText(a.evidence.attemptId, b.evidence.attemptId);
}

function sameQuestion(attempt: DualBacktraceAttemptInput, target: DualBacktraceTarget) {
  // 自编题以原卷事实为来源锚点，卷内题项才标识具体题目。
  if (attempt.questionId === attempt.paperId) {
    return target.questionId === undefined && attempt.paperId === target.paperId && attempt.itemId === target.itemId;
  }
  return attempt.questionId === target.questionId;
}

function eligibleAttempts(input: BuildDualBacktraceInput) {
  const latest = new Map<string, DualBacktraceAttemptInput>();
  const retracted = new Set<FactId>();
  for (const a of input.attempts) {
    if (a.retracted === true) retracted.add(a.attemptId);
    latest.set(`${a.attemptId}\0${a.itemId ?? a.questionId}`, a);
  }
  const active: DualBacktraceAttemptInput[] = [];
  const targetHistory: DualBacktraceAttemptInput[] = [];
  let excluded: DualBacktraceAttemptInput | undefined;
  for (const a of latest.values()) {
    if (retracted.has(a.attemptId) || input.revokedIds?.has(a.attemptId) || input.revokedIds?.has(a.questionId) ||
        (a.paperId !== undefined && input.revokedIds?.has(a.paperId))) continue;
    if (!purposeAllowed(a.purpose, input.requiredPurpose)) continue;
    active.push(a);
    if (sameQuestion(a, input.target)) targetHistory.push(a);
    if (a.attemptId === input.target.excludeAttemptId && (input.target.itemId === undefined || a.itemId === input.target.itemId)) {
      excluded ??= a;
    }
  }
  return { active, targetHistory, excluded, excludedRevokedCount: latest.size - active.length };
}

function recordChapter(index: Map<FactId, FactId>, id: FactId, chapter: FactId) {
  const current = index.get(id);
  if (current === undefined || compareText(chapter, current) < 0) index.set(id, chapter);
}

function backtraceGraph({ edges, revokedIds }: BuildDualBacktraceInput) {
  const questionConcepts = new Map<FactId, Set<FactId>>();
  const questionArchetypes = new Map<FactId, Set<FactId>>();
  const variants = new Map<FactId, Set<FactId>>();
  const mapped = new Map<FactId, FactId>();
  const explained = new Map<FactId, FactId>();
  for (const { kind, fromId, toId, retracted } of edges ?? []) {
    if (retracted === true || revokedIds?.has(fromId) || revokedIds?.has(toId)) continue;
    if (kind === 'targets_concept') addSetValue(questionConcepts, fromId, toId);
    else if (kind === 'instance_of' || kind === 'canonical_archetype') {
      addSetValue(questionArchetypes, fromId, toId);
      addSetValue(questionArchetypes, toId, toId);
    } else if (kind === 'variant_of' && fromId !== toId) {
      addSetValue(variants, fromId, toId);
      addSetValue(variants, toId, fromId);
    } else if (kind === 'maps_to_chapter') recordChapter(mapped, fromId, toId);
    else if (kind === 'explains') recordChapter(explained, toId, fromId);
  }

  function linksFor(subject: DualBacktraceTarget, history?: readonly DualBacktraceAttemptInput[]) {
    const { questionId } = subject;
    const concepts = new Set(questionId === undefined ? undefined : questionConcepts.get(questionId));
    const archetypes = new Set(questionId === undefined ? undefined : questionArchetypes.get(questionId));
    function include(source: DualBacktraceTarget) {
      for (const id of source.conceptIds ?? []) if (!revokedIds?.has(id)) concepts.add(id);
      for (const id of source.archetypeIds ?? []) if (!revokedIds?.has(id)) archetypes.add(id);
    }
    include(subject);
    // Only the target inherits other active attempts on the same question, including the excluded attempt.
    for (const a of history ?? []) include(a);
    for (const arch of archetypes) {
      for (const id of questionConcepts.get(arch) ?? []) concepts.add(id);
    }
    return { concepts, archetypes };
  }

  const direct = (id: FactId) => mapped.get(id) ?? explained.get(id);
  function chapterFor(
    { chapterId, questionId }: DualBacktraceTarget, { concepts, archetypes }: ReturnType<typeof linksFor>, textbookPageId?: FactId,
  ) {
    if (chapterId !== undefined && !revokedIds?.has(chapterId)) return chapterId;
    const question = questionId === undefined ? undefined : direct(questionId);
    if (question !== undefined) return question;
    if (textbookPageId !== undefined && mapped.has(textbookPageId)) return mapped.get(textbookPageId);
    // Concept mappings outrank all explanations. Archetypes instead resolve both per ID.
    const ordered = [...concepts].sort(compareText);
    for (const index of [mapped, explained]) {
      for (const id of ordered) if (index.has(id)) return index.get(id);
    }
    for (const id of [...archetypes].sort(compareText)) {
      const hit = direct(id);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  return { linksFor, chapterFor, variants };
}

function variantFamily(questionId: FactId | undefined, variants: ReadonlyMap<FactId, Set<FactId>>) {
  const family = new Set<FactId>();
  if (questionId === undefined) return family;
  family.add(questionId);
  // Set iteration visits newly inserted neighbors once, even in cycles.
  for (const id of family) {
    for (const neighbor of variants.get(id) ?? []) family.add(neighbor);
  }
  family.delete(questionId);
  return family;
}

function intersects(left: ReadonlySet<FactId>, right: ReadonlySet<FactId>) {
  for (const id of left) if (right.has(id)) return true;
  return false;
}

function classifyAttempt(attempt: DualBacktraceAttemptInput, targetStage: string | null, sameBlocked: boolean) {
  if (attempt.verdict === 'incorrect' || attempt.verdict === 'partial') {
    const stage = normalizeStage(attempt.errorStage);
    return targetStage === null || stage === targetStage ? { kind: 'mistake' as const, stage } : null;
  }
  const help = attempt.helpExposure;
  if (attempt.verdict !== 'correct' || sameBlocked || attempt.independent === false) return null;
  return help === 'none' || help === 'unexposed' ? { kind: 'success', help } as const : null;
}

export function buildDualBacktrace(input: BuildDualBacktraceInput): DualBacktraceResult {
  const { target, revokedIds } = input;
  const { active, targetHistory, excluded, excludedRevokedCount } = eligibleAttempts(input);
  const { linksFor, chapterFor, variants } = backtraceGraph(input);
  const targetLinks = linksFor(target, targetHistory);
  const family = variantFamily(target.questionId, variants);
  const fallback = excluded?.chapterId;
  const targetChapterId = chapterFor(target, targetLinks) ?? (fallback !== undefined && !revokedIds?.has(fallback) ? fallback : undefined);
  const targetStage = normalizeStage(target.errorStage);
  const similarMistakes: DualBacktraceSimilarMistake[] = [];
  const independentSuccesses: DualBacktraceIndependentSuccess[] = [];

  for (const attempt of active) {
    if (attempt.attemptId === target.excludeAttemptId) continue;
    const sameQ = sameQuestion(attempt, target);
    const match = classifyAttempt(attempt, targetStage, sameQ && input.allowSameQuestionSuccess !== true);
    if (!match) continue;
    const links = linksFor(attempt);
    const structural: DualBacktraceSuccessMatchBasis[] = [];
    if (intersects(links.archetypes, targetLinks.archetypes)) structural.push('archetype');
    if (family.has(attempt.questionId)) structural.push('variant_family');
    if (intersects(links.concepts, targetLinks.concepts)) structural.push('concept');
    if (sameQ) structural.push('same_question');
    if (!structural.length && (match.kind === 'success' || targetStage === null)) continue;

    const chapter = chapterFor(attempt, links, attempt.textbookPageId);
    const crossChapter = targetChapterId !== undefined && chapter !== undefined && chapter !== targetChapterId;
    if (match.kind === 'mistake') {
      const { stage } = match;
      const matchBasis: DualBacktraceMistakeMatchBasis[] = targetStage === null ? structural : ['error_stage', ...structural];
      similarMistakes.push({
        evidence: buildEvidence(attempt, attempt.helpExposure, chapter, revokedIds),
        inference: {
          errorStage: stage,
          mechanismSummary: describeMechanism(stage, attempt.errorSummary, matchBasis),
          matchBasis,
          matchStrength: structural.length > 0 ? 'same_cause' : 'similar_clue',
          crossChapter,
          provenance: 'system_inference',
        },
      });
    } else {
      const titlePart = attempt.questionTitle?.trim() ? `「${attempt.questionTitle.trim()}」` : '该相似结构题';
      const matched = structural.map(m => BASIS_LABELS[m]).join('、');
      independentSuccesses.push({
        evidence: buildEvidence(attempt, match.help, chapter, revokedIds),
        inference: {
          transferBridge: `${crossChapter ? '跨章节' : ''}${matched}可迁移先例：你曾独立解出${titlePart}，可迁移复用当时的解题脚手架`,
          matchBasis: structural,
          crossChapter,
          provenance: 'system_inference',
        },
      });
    }
  }
  const limit = input.limit !== undefined && Number.isFinite(input.limit) ? Math.max(0, Math.floor(input.limit)) : 5;
  return {
    target: targetChapterId === undefined ? target : { ...target, chapterId: targetChapterId },
    similarMistakes: similarMistakes.sort(compareRanked).slice(0, limit),
    independentSuccesses: independentSuccesses.sort(compareRanked).slice(0, limit),
    excludedRevokedCount,
  };
}

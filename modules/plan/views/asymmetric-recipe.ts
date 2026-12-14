/** Data-driven Asymmetric Curriculum Recipe allocator (S3 / N6.1) and Soft Fault-to-Microcard Dripping (N6.2). */
export type CurriculumTrack = 'memory' | 'fluency' | 'construction' | 'context_input';
export type TrackBudgetRule = { readonly track: CurriculumTrack; readonly maxMinutes: number; readonly minMinutes?: number; readonly revisitDays: number; readonly enabled: boolean };
export type SubjectTrackRecipe = {
  readonly recipeId: string; readonly subjectLabel: string; readonly studyStage?: string; readonly targetLevel?: string;
  readonly totalBudgetMinutes: number; readonly inScopeTopics?: readonly string[]; readonly tracks: readonly TrackBudgetRule[];
};
export type FaultWitnessInput = {
  readonly attemptId: string; readonly questionId: string; readonly conceptId: string; readonly conceptTitle: string;
  readonly errorStage: 'reading' | 'modeling' | 'strategy' | 'execution' | 'expression';
  readonly witnessKind: 'direct_criterion' | 'single_kc' | 'unlocalized_joint' | 'none';
  readonly occurredAt: string; readonly stabilizedCardCount?: number; readonly revoked?: boolean;
};
export type FaultMicrocardDripProposal = {
  readonly dripId: string; readonly attemptId: string; readonly questionId: string;
  readonly conceptId: string; readonly conceptTitle: string; readonly errorStage: FaultWitnessInput['errorStage'];
  readonly cardCount: 1 | 2; readonly caption: string;
  readonly revocable: true; readonly locksAdvancedTasks: false; readonly autoWritesMastery: false;
  readonly reentrySuggestion?: { readonly kind: 'reentry_isomorphic_variant'; readonly conceptId: string; readonly reason: string };
};

export const ALL_CURRICULUM_TRACKS: readonly CurriculumTrack[] = ['memory', 'fluency', 'construction', 'context_input'];
const DRIP_STAGES = new Set<FaultWitnessInput['errorStage']>(['reading', 'modeling', 'execution']);

export function candidateTrackFor(candidate: { readonly kind: string; readonly minutes: number }): CurriculumTrack {
  if (candidate.kind === 'lesson') return 'context_input';
  if (candidate.kind === 'review' && candidate.minutes <= 10) return 'memory';
  if (candidate.kind === 'exam' || (candidate.kind === 'review' && candidate.minutes > 10)) return 'construction';
  return 'fluency';
}

export const BALANCED_RECIPE: SubjectTrackRecipe = {
  recipeId: 'template-balanced', subjectLabel: '均衡探索（四轨均衡，按需微调）', totalBudgetMinutes: 45,
  tracks: [
    { track: 'memory', maxMinutes: 10, minMinutes: 5, revisitDays: 1, enabled: true },
    { track: 'fluency', maxMinutes: 15, minMinutes: 5, revisitDays: 2, enabled: true },
    { track: 'construction', maxMinutes: 15, minMinutes: 5, revisitDays: 2, enabled: true },
    { track: 'context_input', maxMinutes: 10, revisitDays: 2, enabled: true },
  ],
};

export function projectFaultMicrocardDrips(
  faults: readonly FaultWitnessInput[],
  options: { readonly maxDrips?: number; readonly revokedIds?: ReadonlySet<string> } = {},
): readonly FaultMicrocardDripProposal[] {
  const maxDrips = Math.max(0, Math.floor(options.maxDrips ?? 6));
  const revoked = options.revokedIds;
  const seenConcepts = new Set<string>();
  const proposals: FaultMicrocardDripProposal[] = [];

  for (const fault of faults) {
    if (proposals.length >= maxDrips) break;
    const dripId = `drip:${fault.attemptId}:${fault.conceptId}`;
    const isRevoked = fault.revoked === true ||
      Boolean(revoked && (revoked.has(dripId) || revoked.has(fault.attemptId) || revoked.has(fault.questionId) || revoked.has(fault.conceptId)));
    if (isRevoked || (fault.witnessKind !== 'direct_criterion' && fault.witnessKind !== 'single_kc') ||
        !DRIP_STAGES.has(fault.errorStage) || seenConcepts.has(fault.conceptId)) continue;
    seenConcepts.add(fault.conceptId);
    const cardCount: 1 | 2 = fault.errorStage === 'modeling' ? 2 : 1;
    proposals.push({
      dripId, attemptId: fault.attemptId, questionId: fault.questionId, conceptId: fault.conceptId,
      conceptTitle: fault.conceptTitle, errorStage: fault.errorStage, cardCount,
      caption: `已析出 ${cardCount} 张「${fault.conceptTitle}」微卡留待碎片消化（可随时撤销，不锁定高阶任务）`,
      revocable: true, locksAdvancedTasks: false, autoWritesMastery: false,
      ...((fault.stabilizedCardCount ?? 0) >= 1 ? {
        reentrySuggestion: {
          kind: 'reentry_isomorphic_variant' as const, conceptId: fault.conceptId,
          reason: `「${fault.conceptTitle}」微卡已初步稳固，建议在「今天」顺势回攻 1 道同构大题变式。`,
        },
      } : {}),
    });
  }
  return proposals;
}

/**
 * Pure data-driven Asymmetric Curriculum Recipe allocator (S3 / N6.1)
 * and Soft Fault-to-Microcard Dripping projector (N6.2).
 *
 * Iron laws:
 * - Zero hardcoded subject names in scheduling logic: adding a new subject is pure data.
 * - Four orthogonal tracks (`memory`, `fluency`, `construction`, `context_input`) are
 *   strictly decoupled from KLI classes; passive `context_input` reading NEVER writes `observed`.
 * - Out-of-scope / unstarted topics (`inScopeTopics`) are excluded cleanly and NEVER marked weak.
 * - N6.2 microcard drips are strictly revocable, bounded (<= 2 per fault), and NEVER hard-lock
 *   high-order tasks (`locksAdvancedTasks: false`).
 */

export type CurriculumTrack = 'memory' | 'fluency' | 'construction' | 'context_input';

export type TrackBudgetRule = {
  readonly track: CurriculumTrack;
  readonly maxMinutes: number;
  readonly minMinutes?: number;
  readonly revisitDays: number;
  readonly enabled: boolean;
};

export type SubjectTrackRecipe = {
  readonly recipeId: string;
  readonly subjectLabel: string;
  readonly studyStage?: string;
  readonly targetLevel?: string;
  readonly totalBudgetMinutes: number;
  readonly inScopeTopics?: readonly string[];
  readonly tracks: readonly TrackBudgetRule[];
};

export type RecipeCandidate = {
  readonly id: string;
  readonly title: string;
  readonly topic: string;
  readonly track: CurriculumTrack;
  readonly minutes: number;
  readonly priority: number;
  readonly authorized?: boolean;
  readonly revoked?: boolean;
};

export type AllocatedTrackItem = {
  readonly id: string;
  readonly title: string;
  readonly topic: string;
  readonly track: CurriculumTrack;
  readonly minutes: number;
  readonly grantsMasteryEvidence: boolean;
  readonly evidencePolicy: 'independent_submission_required' | 'context_input_never_writes_observed';
};

export type AsymmetricAllocationResult = {
  readonly recipeId: string;
  readonly subjectLabel: string;
  readonly totalMinutesUsed: number;
  readonly totalBudgetMinutes: number;
  readonly items: readonly AllocatedTrackItem[];
  readonly minutesByTrack: Readonly<Record<CurriculumTrack, number>>;
  readonly outOfScopeCandidateIds: readonly string[];
  readonly supplyGapTracks: readonly CurriculumTrack[];
};

export const ALL_CURRICULUM_TRACKS: readonly CurriculumTrack[] = [
  'memory',
  'fluency',
  'construction',
  'context_input',
];

export function candidateTrackFor(candidate: { readonly kind: string; readonly minutes: number }): CurriculumTrack {
  if (candidate.kind === 'lesson') return 'context_input';
  if (candidate.kind === 'review' && candidate.minutes <= 10) return 'memory';
  if (candidate.kind === 'exam' || (candidate.kind === 'review' && candidate.minutes > 10)) return 'construction';
  return 'fluency';
}

export type RecipeTemplateKey = 'balanced' | 'derivation_heavy' | 'mechanism_synthesis' | 'immersion_output';

/**
 * Domain-agnostic cognitive-structure starter templates (pure data, zero hardcoded school subjects).
 * Any discipline (physics, CS, law, medicine, history, languages, music, math, etc.) can start
 * from a structural template or persist a fully custom SubjectTrackRecipe.
 */
export const RECIPE_TEMPLATES: Readonly<Record<RecipeTemplateKey, SubjectTrackRecipe>> = {
  balanced: {
    recipeId: 'template-balanced',
    subjectLabel: '均衡探索（四轨均衡，按需微调）',
    totalBudgetMinutes: 45,
    tracks: [
      { track: 'memory', maxMinutes: 10, minMinutes: 5, revisitDays: 1, enabled: true },
      { track: 'fluency', maxMinutes: 15, minMinutes: 5, revisitDays: 2, enabled: true },
      { track: 'construction', maxMinutes: 15, minMinutes: 5, revisitDays: 2, enabled: true },
      { track: 'context_input', maxMinutes: 10, revisitDays: 2, enabled: true },
    ],
  },
  derivation_heavy: {
    recipeId: 'template-derivation-heavy',
    subjectLabel: '推演求解（薄记忆轨 + 执行熟练与综合建构主预算）',
    totalBudgetMinutes: 50,
    tracks: [
      { track: 'memory', maxMinutes: 6, revisitDays: 3, enabled: true },
      { track: 'fluency', maxMinutes: 20, minMinutes: 8, revisitDays: 1, enabled: true },
      { track: 'construction', maxMinutes: 24, minMinutes: 10, revisitDays: 2, enabled: true },
      { track: 'context_input', maxMinutes: 0, revisitDays: 7, enabled: false },
    ],
  },
  mechanism_synthesis: {
    recipeId: 'template-mechanism-synthesis',
    subjectLabel: '概念机理（性质记忆并行原理建构）',
    totalBudgetMinutes: 45,
    tracks: [
      { track: 'memory', maxMinutes: 12, minMinutes: 4, revisitDays: 1, enabled: true },
      { track: 'construction', maxMinutes: 20, minMinutes: 8, revisitDays: 2, enabled: true },
      { track: 'fluency', maxMinutes: 13, revisitDays: 2, enabled: true },
      { track: 'context_input', maxMinutes: 0, revisitDays: 7, enabled: false },
    ],
  },
  immersion_output: {
    recipeId: 'template-immersion-output',
    subjectLabel: '语境沉浸（高频提取 + 语境输入 + 周期建构输出）',
    totalBudgetMinutes: 40,
    tracks: [
      { track: 'memory', maxMinutes: 15, minMinutes: 5, revisitDays: 1, enabled: true },
      { track: 'context_input', maxMinutes: 15, minMinutes: 5, revisitDays: 1, enabled: true },
      { track: 'fluency', maxMinutes: 10, revisitDays: 2, enabled: true },
      { track: 'construction', maxMinutes: 15, revisitDays: 7, enabled: true },
    ],
  },
};

const ALL_TRACKS = ALL_CURRICULUM_TRACKS;

export function allocateAsymmetricTracks(
  recipe: SubjectTrackRecipe,
  candidates: readonly RecipeCandidate[],
): AsymmetricAllocationResult {
  const totalBudget = Math.max(0, Math.floor(recipe.totalBudgetMinutes));
  const scopeSet = recipe.inScopeTopics !== undefined ? new Set(recipe.inScopeTopics) : null;
  const rulesByTrack = new Map<CurriculumTrack, TrackBudgetRule>();
  for (const rule of recipe.tracks) {
    if (rule.enabled && rule.maxMinutes > 0) rulesByTrack.set(rule.track, rule);
  }

  const outOfScopeCandidateIds: string[] = [];
  const eligibleByTrack = new Map<CurriculumTrack, RecipeCandidate[]>();
  for (const track of ALL_TRACKS) eligibleByTrack.set(track, []);

  for (const cand of candidates) {
    if (cand.revoked === true || cand.authorized === false) continue;
    if (!Number.isFinite(cand.minutes) || cand.minutes <= 0) continue;
    if (scopeSet && !scopeSet.has(cand.topic)) {
      outOfScopeCandidateIds.push(cand.id);
      continue;
    }
    if (!rulesByTrack.has(cand.track)) continue;
    eligibleByTrack.get(cand.track)!.push(cand);
  }
  for (const list of eligibleByTrack.values()) {
    list.sort((a, b) => b.priority - a.priority || a.minutes - b.minutes || a.id.localeCompare(b.id));
  }

  const minutesByTrack: Record<CurriculumTrack, number> = {
    memory: 0, fluency: 0, construction: 0, context_input: 0,
  };
  const items: AllocatedTrackItem[] = [];
  const pickedIds = new Set<string>();
  let usedTotal = 0;

  const tryPick = (cand: RecipeCandidate, cap: number): boolean => {
    if (pickedIds.has(cand.id)) return false;
    if (usedTotal + cand.minutes > totalBudget) return false;
    if (minutesByTrack[cand.track] + cand.minutes > cap) return false;
    pickedIds.add(cand.id);
    usedTotal += cand.minutes;
    minutesByTrack[cand.track] += cand.minutes;
    const isContextInput = cand.track === 'context_input';
    items.push({
      id: cand.id,
      title: cand.title,
      topic: cand.topic,
      track: cand.track,
      minutes: cand.minutes,
      grantsMasteryEvidence: !isContextInput,
      evidencePolicy: isContextInput ? 'context_input_never_writes_observed' : 'independent_submission_required',
    });
    return true;
  };

  // Pass 1: satisfy configured track floors (minMinutes) in recipe declaration order.
  for (const rule of recipe.tracks) {
    if (!rule.enabled || rule.maxMinutes <= 0) continue;
    const floor = Math.min(rule.maxMinutes, Math.max(0, rule.minMinutes ?? 0));
    if (floor <= 0) continue;
    for (const cand of eligibleByTrack.get(rule.track) ?? []) {
      if (minutesByTrack[rule.track] >= floor) break;
      tryPick(cand, rule.maxMinutes);
    }
  }

  // Pass 2: fill remaining global budget by highest candidate priority respecting per-track caps.
  const remaining = ALL_TRACKS.flatMap(track => eligibleByTrack.get(track) ?? [])
    .sort((a, b) => b.priority - a.priority || a.minutes - b.minutes || a.id.localeCompare(b.id));
  for (const cand of remaining) {
    const rule = rulesByTrack.get(cand.track);
    if (!rule) continue;
    tryPick(cand, rule.maxMinutes);
  }

  const supplyGapTracks: CurriculumTrack[] = [];
  for (const rule of recipe.tracks) {
    if (!rule.enabled || rule.maxMinutes <= 0) continue;
    if (minutesByTrack[rule.track] === 0) supplyGapTracks.push(rule.track);
  }

  return {
    recipeId: recipe.recipeId,
    subjectLabel: recipe.subjectLabel,
    totalMinutesUsed: usedTotal,
    totalBudgetMinutes: totalBudget,
    items,
    minutesByTrack,
    outOfScopeCandidateIds,
    supplyGapTracks,
  };
}

export type FaultWitnessInput = {
  readonly attemptId: string;
  readonly questionId: string;
  readonly conceptId: string;
  readonly conceptTitle: string;
  readonly errorStage: 'reading' | 'modeling' | 'strategy' | 'execution' | 'expression';
  readonly witnessKind: 'direct_criterion' | 'single_kc' | 'unlocalized_joint' | 'none';
  readonly occurredAt: string;
  readonly stabilizedCardCount?: number;
  readonly revoked?: boolean;
};

export type FaultMicrocardDripProposal = {
  readonly dripId: string;
  readonly attemptId: string;
  readonly questionId: string;
  readonly conceptId: string;
  readonly conceptTitle: string;
  readonly errorStage: FaultWitnessInput['errorStage'];
  readonly cardCount: 1 | 2;
  readonly caption: string;
  readonly revocable: true;
  readonly locksAdvancedTasks: false;
  readonly autoWritesMastery: false;
  readonly reentrySuggestion?: {
    readonly kind: 'reentry_isomorphic_variant';
    readonly conceptId: string;
    readonly reason: string;
  };
};

const DRIP_STAGES = new Set<FaultWitnessInput['errorStage']>(['reading', 'modeling', 'execution']);

/** Project revocable N6.2 fault-to-microcard drips strictly from direct/single-KC witnesses. */
export function projectFaultMicrocardDrips(
  faults: readonly FaultWitnessInput[],
  options: { readonly maxDrips?: number; readonly revokedIds?: ReadonlySet<string> } = {},
): readonly FaultMicrocardDripProposal[] {
  const maxDrips = Math.max(0, Math.floor(options.maxDrips ?? 6));
  const revokedIds = options.revokedIds;
  const seenConcepts = new Set<string>();
  const proposals: FaultMicrocardDripProposal[] = [];

  for (const fault of faults) {
    if (proposals.length >= maxDrips) break;
    if (fault.revoked === true) continue;
    const dripId = `drip:${fault.attemptId}:${fault.conceptId}`;
    if (
      revokedIds &&
      (revokedIds.has(dripId) ||
        revokedIds.has(fault.attemptId) ||
        revokedIds.has(fault.questionId) ||
        revokedIds.has(fault.conceptId))
    )
      continue;
    if (fault.witnessKind !== 'direct_criterion' && fault.witnessKind !== 'single_kc') continue;
    if (!DRIP_STAGES.has(fault.errorStage)) continue;
    if (seenConcepts.has(fault.conceptId)) continue;
    seenConcepts.add(fault.conceptId);

    const cardCount: 1 | 2 = fault.errorStage === 'modeling' ? 2 : 1;
    const stabilized = (fault.stabilizedCardCount ?? 0) >= 1;
    proposals.push({
      dripId,
      attemptId: fault.attemptId,
      questionId: fault.questionId,
      conceptId: fault.conceptId,
      conceptTitle: fault.conceptTitle,
      errorStage: fault.errorStage,
      cardCount,
      caption: `已析出 ${cardCount} 张「${fault.conceptTitle}」微卡留待碎片消化（可随时撤销，不锁定高阶任务）`,
      revocable: true,
      locksAdvancedTasks: false,
      autoWritesMastery: false,
      ...(stabilized ? {
        reentrySuggestion: {
          kind: 'reentry_isomorphic_variant' as const,
          conceptId: fault.conceptId,
          reason: `「${fault.conceptTitle}」微卡已初步稳固，建议在「今天」顺势回攻 1 道同构大题变式。`,
        },
      } : {}),
    });
  }
  return proposals;
}

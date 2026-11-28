/**
 * A2 (First-Step Commitment + Optional Condition Highlight, N5.2 + N5.1)
 * and A8 (Owner-pardoned N2.4 Blind Diff Duel / Contrasting Cases).
 *
 * Iron laws:
 * - A2 accepts multiple valid opening moves, leaves ambiguous entries `unknown`, keeps condition
 *   highlighting strictly optional (zero auto-radar hints), and separates `reading` vs `modeling`.
 * - A8 enforces revocation, `purpose`, and `accessEpoch` checks before including any past learner
 *   draft; conceals author identity before submit; grades only verifiable divergence lines & facts
 *   (subjective style stays `unknown`).
 */

export type FirstStepOption = {
  readonly id: string;
  readonly label: string;
  readonly status: 'valid' | 'distractor' | 'ambiguous';
  readonly failureStage?: 'reading' | 'modeling' | 'strategy';
  readonly explanation: string;
};

export type FirstStepTaskSpec = {
  readonly taskId: string;
  readonly promptConditions: readonly { readonly id: string; readonly text: string; readonly critical: boolean }[];
  readonly options: readonly FirstStepOption[];
};

export type FirstStepEvaluation = {
  readonly taskId: string;
  readonly verdict: 'correct' | 'incorrect' | 'unknown';
  readonly diagnosedStage: 'reading' | 'modeling' | 'strategy' | null;
  readonly highlightedConditionIds: readonly string[];
  readonly missedCriticalConditionIds: readonly string[];
  readonly explanation: string;
  readonly evidenceEligibility: 'strategy_observed' | 'unknown_ambiguous';
};

export function evaluateFirstStepCommit(
  spec: FirstStepTaskSpec,
  submission: {
    readonly selectedStepId: string;
    readonly highlightedConditionIds?: readonly string[];
  },
): FirstStepEvaluation {
  const chosen = spec.options.find(opt => opt.id === submission.selectedStepId);
  const highlighted = [...new Set(submission.highlightedConditionIds ?? [])];
  const highlightedSet = new Set(highlighted);
  const missedCritical = spec.promptConditions
    .filter(c => c.critical && !highlightedSet.has(c.id))
    .map(c => c.id);

  if (!chosen || chosen.status === 'ambiguous') {
    return {
      taskId: spec.taskId,
      verdict: 'unknown',
      diagnosedStage: null,
      highlightedConditionIds: highlighted,
      missedCriticalConditionIds: missedCritical,
      explanation: chosen?.explanation ?? '所选开局存在合理歧义，保守保留为 unknown。',
      evidenceEligibility: 'unknown_ambiguous',
    };
  }

  if (chosen.status === 'valid') {
    return {
      taskId: spec.taskId,
      verdict: 'correct',
      diagnosedStage: null,
      highlightedConditionIds: highlighted,
      missedCriticalConditionIds: missedCritical,
      explanation: chosen.explanation,
      evidenceEligibility: 'strategy_observed',
    };
  }

  // Distinguish reading omission vs modeling translation error when optional highlights were provided.
  const diagnosedStage =
    chosen.failureStage ??
    (highlighted.length > 0 && missedCritical.length > 0 ? 'reading' : 'modeling');

  return {
    taskId: spec.taskId,
    verdict: 'incorrect',
    diagnosedStage,
    highlightedConditionIds: highlighted,
    missedCriticalConditionIds: missedCritical,
    explanation: chosen.explanation,
    evidenceEligibility: 'strategy_observed',
  };
}

export type BlindDiffDraftInput = {
  readonly draftId: string;
  readonly origin: 'learner_past_mistake' | 'reference_solution' | 'canonical_flawed';
  readonly lines: readonly string[];
  readonly daysAgo?: number;
  readonly accessEpoch?: string;
  readonly purpose?: readonly string[];
  readonly revoked?: boolean;
};

export type BlindDiffDuelInput = {
  readonly duelId: string;
  readonly prompt: string;
  readonly leftDraft: BlindDiffDraftInput;
  readonly rightDraft: BlindDiffDraftInput;
  readonly verifiableDivergenceLine: number; // 1-based line number
  readonly correctDraftId: string;
  readonly expectedSynthesisKeypoints: readonly string[];
  readonly seed?: string;
  readonly requiredPurpose?: string;
  readonly minAccessEpoch?: string;
  readonly revokedIds?: ReadonlySet<string>;
};

export type BlindDiffSlot = {
  readonly slot: 'A' | 'B';
  readonly lines: readonly string[];
};

export type BlindDiffPreparedDuel = {
  readonly duelId: string;
  readonly prompt: string;
  readonly slots: readonly [BlindDiffSlot, BlindDiffSlot];
  readonly internalMapping: {
    readonly slotAId: string;
    readonly slotBId: string;
    readonly correctSlot: 'A' | 'B';
    readonly learnerPastSlot: 'A' | 'B' | null;
    readonly learnerPastDaysAgo: number | null;
  };
  readonly verifiableDivergenceLine: number;
};

export type BlindDiffEvaluation = {
  readonly duelId: string;
  readonly divergenceHit: boolean;
  readonly verdictHit: boolean;
  readonly scoreNorm: number;
  readonly subjectiveStyleStatus: 'unknown';
  readonly writesObserved: boolean;
  readonly selfReflectionReveal: string | null;
};

const NUMERIC_EPOCH = /^(?:0|[1-9]\d*)$/;

function epochMeetsMinimum(actual: string | undefined, minimum: string): boolean {
  if (!actual || !NUMERIC_EPOCH.test(minimum) || !NUMERIC_EPOCH.test(actual)) return false;
  return BigInt(actual) >= BigInt(minimum);
}

function draftAuthorized(
  draft: BlindDiffDraftInput,
  requiredPurpose: string | undefined,
  minAccessEpoch: string | undefined,
  revokedIds: ReadonlySet<string> | undefined,
): boolean {
  if (draft.revoked === true || revokedIds?.has(draft.draftId)) return false;
  if (requiredPurpose) {
    if (!draft.purpose?.length) return false;
    if (!draft.purpose.includes(requiredPurpose) && !draft.purpose.includes('all')) return false;
  }
  if (minAccessEpoch !== undefined && !epochMeetsMinimum(draft.accessEpoch, minAccessEpoch)) return false;
  return true;
}

function deterministicFlip(seed: string): boolean {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 2 === 1;
}

/** Build an anonymized A/B blind duel; returns null if either draft fails revocation/purpose/epoch checks. */
export function buildBlindDiffDuel(input: BlindDiffDuelInput): BlindDiffPreparedDuel | null {
  const reqPurpose = input.requiredPurpose?.trim() || undefined;
  if (
    !draftAuthorized(input.leftDraft, reqPurpose, input.minAccessEpoch, input.revokedIds) ||
    !draftAuthorized(input.rightDraft, reqPurpose, input.minAccessEpoch, input.revokedIds)
  ) {
    return null;
  }
  if (input.verifiableDivergenceLine < 1) return null;
  if (input.correctDraftId !== input.leftDraft.draftId && input.correctDraftId !== input.rightDraft.draftId) {
    return null;
  }

  const flip = deterministicFlip(input.seed ?? `${input.duelId}:${input.leftDraft.draftId}:${input.rightDraft.draftId}`);
  const slotADraft = flip ? input.rightDraft : input.leftDraft;
  const slotBDraft = flip ? input.leftDraft : input.rightDraft;

  const learnerPastSlot =
    slotADraft.origin === 'learner_past_mistake'
      ? 'A'
      : slotBDraft.origin === 'learner_past_mistake'
        ? 'B'
        : null;
  const pastDraft = learnerPastSlot === 'A' ? slotADraft : learnerPastSlot === 'B' ? slotBDraft : null;

  return {
    duelId: input.duelId,
    prompt: input.prompt.trim(),
    slots: [
      { slot: 'A', lines: slotADraft.lines },
      { slot: 'B', lines: slotBDraft.lines },
    ],
    internalMapping: {
      slotAId: slotADraft.draftId,
      slotBId: slotBDraft.draftId,
      correctSlot: input.correctDraftId === slotADraft.draftId ? 'A' : 'B',
      learnerPastSlot,
      learnerPastDaysAgo: pastDraft?.daysAgo ?? null,
    },
    verifiableDivergenceLine: input.verifiableDivergenceLine,
  };
}

export function evaluateBlindDiffDuel(
  prepared: BlindDiffPreparedDuel,
  submission: { readonly selectedDivergenceLine: number; readonly chosenValidSlot: 'A' | 'B' },
): BlindDiffEvaluation {
  const divergenceHit = submission.selectedDivergenceLine === prepared.verifiableDivergenceLine;
  const verdictHit = submission.chosenValidSlot === prepared.internalMapping.correctSlot;
  const scoreNorm = ((divergenceHit ? 1 : 0) + (verdictHit ? 1 : 0)) / 2;
  const pastSlot = prepared.internalMapping.learnerPastSlot;
  const days = prepared.internalMapping.learnerPastDaysAgo;
  const selfReflectionReveal = pastSlot
    ? verdictHit && divergenceHit
      ? `自省彩蛋：方案 ${pastSlot} 正是你${days ? ` ${days} 天前` : '早先'}的匿名旧错稿，这次你亲手定位并修正了当时的分叉点。`
      : `自省彩蛋：方案 ${pastSlot} 正是你${days ? ` ${days} 天前` : '早先'}的匿名旧错稿，建议重点对照第 ${prepared.verifiableDivergenceLine} 行的分叉条件。`
    : null;

  return {
    duelId: prepared.duelId,
    divergenceHit,
    verdictHit,
    scoreNorm,
    subjectiveStyleStatus: 'unknown',
    writesObserved: true,
    selfReflectionReveal,
  };
}

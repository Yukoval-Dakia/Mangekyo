export const autonomyReadinessLevels = [
  'full_support',
  'guided_fade',
  'craft_first',
  'solo_ready',
] as const;
export type AutonomyReadiness = (typeof autonomyReadinessLevels)[number];

export const scaffoldLevels = ['guided', 'minimal_nudge', 'independent_check'] as const;
export type ScaffoldLevel = (typeof scaffoldLevels)[number];

export const TIRED_NIGHT_START_HOUR = 21.5;
export const TIRED_NIGHT_END_HOUR = 5;
export const EXAM_FULL_SUPPORT_HOURS = 48;
export const MAX_SELF_CHECK_LENS_PER_PAPER = 2;
export const SELF_CHECK_LENS_SECONDS = 15;

export const CHEAP_SELF_CHECK_KINDS = ['unit', 'dimension', 'extreme_case', 'sign_check'] as const;
export type CheapSelfCheckKind = (typeof CHEAP_SELF_CHECK_KINDS)[number];

export const STUCK_POINT_OPTIONS = [
  { id: 'setup', label: '列不出第一步' },
  { id: 'transform', label: '中间变形卡住' },
  { id: 'boundary', label: '边界/符号拿不准' },
  { id: 'verify', label: '不确定结果合不合理' },
] as const;

export type DomainAutonomyStats = {
  readonly domain: string;
  readonly independentSolveStreak: number;
  readonly recentIndependentAccuracy: number;
  readonly recentAttemptCount: number;
  readonly craftCardTactics: readonly string[];
};

export type AutonomyGuardState = {
  readonly localHour: number;
  readonly hoursToExam?: number | null;
  readonly carePaused?: boolean;
  readonly frictionSignalActive?: boolean;
  readonly consecutiveFailures?: number;
};

export type LearnerAutonomyOverride = 'auto' | 'full_support';

export type SafetyFallbackReason =
  | 'tired_night'
  | 'pre_exam_48h'
  | 'care_paused'
  | 'friction_signal'
  | 'failure_slope'
  | 'learner_override';

export type AutonomyFadingDecision = {
  readonly domain: string;
  readonly readiness: AutonomyReadiness;
  readonly scaffoldLevel: ScaffoldLevel;
  readonly showNumericScore: false;
  readonly calmLabel: string;
  readonly safetyFallbackReason: SafetyFallbackReason | null;
  readonly overriddenByLearner: boolean;
};

export type CraftFirstHelpSlice = {
  readonly enabled: boolean;
  readonly tactic: string | null;
  readonly prompt: string;
  readonly escapeActionLabel: '试过了，讲下一步';
  readonly zeroPenalty: true;
};

export type SelfCheckFlawInput = {
  readonly id: string;
  readonly kind: CheapSelfCheckKind | 'conceptual';
  readonly location: string;
  readonly promptHint: string;
};

export type SelfCheckLensCard = {
  readonly id: string;
  readonly kind: CheapSelfCheckKind;
  readonly location: string;
  readonly veiledPrompt: string;
  readonly durationSeconds: 15;
  readonly revealActionLabel: '直接看批改';
  readonly zeroPenalty: true;
};

export type SoloFlightSession = {
  readonly active: boolean;
  readonly domain: string;
  readonly durationMinutes: number;
  readonly startedAt: string | null;
  readonly assistantMuted: boolean;
  readonly exitActionLabel: '随时切回陪伴';
  readonly blockedReason: SafetyFallbackReason | null;
};

export type MetacognitiveEvent = {
  readonly claimedMastered: boolean;
  readonly nextIndependentCorrect: boolean;
};

export type MetacognitiveCalibration = {
  readonly bucket: 'well_calibrated' | 'mild_overconfidence' | 'underconfident' | 'insufficient_data';
  readonly sampleCount: number;
  readonly usesSliders: false;
  readonly internalNote: string;
};

const READINESS_TO_SCAFFOLD: Readonly<Record<AutonomyReadiness, ScaffoldLevel>> = {
  full_support: 'guided',
  guided_fade: 'guided',
  craft_first: 'minimal_nudge',
  solo_ready: 'independent_check',
};

const CALM_LABELS: Readonly<Record<AutonomyReadiness, string>> = {
  full_support: '全托陪伴',
  guided_fade: '轻步带练',
  craft_first: '先用自己的手艺单',
  solo_ready: '可独立核验',
};

export function detectSafetyFallback(
  guard: AutonomyGuardState,
): SafetyFallbackReason | null {
  if (guard.carePaused) return 'care_paused';
  if (guard.localHour >= TIRED_NIGHT_START_HOUR || guard.localHour < TIRED_NIGHT_END_HOUR) {
    return 'tired_night';
  }
  if (guard.hoursToExam !== undefined && guard.hoursToExam !== null && guard.hoursToExam <= EXAM_FULL_SUPPORT_HOURS) {
    return 'pre_exam_48h';
  }
  if (guard.frictionSignalActive) return 'friction_signal';
  if ((guard.consecutiveFailures ?? 0) >= 2) return 'failure_slope';
  return null;
}

/**
 * Implicit read-only per-domain autonomy readiness derivation (never shows a numeric score
 * or shaming copy to the learner). Automatically falls back to full_support on tired night
 * (>=21:30), <=48h before exam, carePaused, friction signal, failure slope, or learner override.
 */
export function deriveAutonomyReadiness(
  stats: DomainAutonomyStats,
  guard: AutonomyGuardState,
  learnerOverride: LearnerAutonomyOverride = 'auto',
): AutonomyFadingDecision {
  if (learnerOverride === 'full_support') {
    return {
      domain: stats.domain,
      readiness: 'full_support',
      scaffoldLevel: 'guided',
      showNumericScore: false,
      calmLabel: CALM_LABELS.full_support,
      safetyFallbackReason: 'learner_override',
      overriddenByLearner: true,
    };
  }
  const safetyFallbackReason = detectSafetyFallback(guard);
  if (safetyFallbackReason) {
    return {
      domain: stats.domain,
      readiness: 'full_support',
      scaffoldLevel: 'guided',
      showNumericScore: false,
      calmLabel: CALM_LABELS.full_support,
      safetyFallbackReason,
      overriddenByLearner: false,
    };
  }

  let readiness: AutonomyReadiness = 'full_support';
  if (
    stats.independentSolveStreak >= 5 &&
    stats.recentIndependentAccuracy >= 0.85 &&
    stats.recentAttemptCount >= 6
  ) {
    readiness = 'solo_ready';
  } else if (
    stats.independentSolveStreak >= 3 &&
    stats.recentIndependentAccuracy >= 0.75 &&
    stats.craftCardTactics.length > 0
  ) {
    readiness = 'craft_first';
  } else if (stats.independentSolveStreak >= 2 && stats.recentIndependentAccuracy >= 0.65) {
    readiness = 'guided_fade';
  }

  return {
    domain: stats.domain,
    readiness,
    scaffoldLevel: READINESS_TO_SCAFFOLD[readiness],
    showNumericScore: false,
    calmLabel: CALM_LABELS[readiness],
    safetyFallbackReason: null,
    overriddenByLearner: false,
  };
}

/**
 * When asking for help in a mature domain (craft_first / solo_ready), surface the learner's
 * own Craft Card tactic first with a zero-penalty 1-tap escape hatch.
 */
export function buildCraftFirstHelpSlice(
  decision: AutonomyFadingDecision,
  craftCardTactics: readonly string[],
): CraftFirstHelpSlice {
  const tactic = craftCardTactics.map(item => item.trim()).find(Boolean) ?? null;
  const enabled =
    tactic !== null &&
    (decision.readiness === 'craft_first' || decision.readiness === 'solo_ready');
  return {
    enabled,
    tactic: enabled ? tactic : null,
    prompt: enabled
      ? `先试试你手艺单里这一招：「${tactic}」`
      : '这一步我陪你直接拆开来看。',
    escapeActionLabel: '试过了，讲下一步',
    zeroPenalty: true,
  };
}

/**
 * Selects at most 1-2 cheap self-checkable flaws (unit/dimension/extreme-case/sign)
 * per paper for a half-veiled 15-second self-check lens with 1-tap zero-penalty reveal.
 */
export function selectSelfCheckLensItems(
  flaws: readonly SelfCheckFlawInput[],
): readonly SelfCheckLensCard[] {
  const cheapSet = new Set<string>(CHEAP_SELF_CHECK_KINDS);
  const selected: SelfCheckLensCard[] = [];
  for (const flaw of flaws) {
    if (!cheapSet.has(flaw.kind)) continue;
    selected.push({
      id: flaw.id,
      kind: flaw.kind as CheapSelfCheckKind,
      location: flaw.location,
      veiledPrompt: `15 秒自检镜头（${flaw.location}）：${flaw.promptHint}`,
      durationSeconds: SELF_CHECK_LENS_SECONDS,
      revealActionLabel: '直接看批改',
      zeroPenalty: true,
    });
    if (selected.length >= MAX_SELF_CHECK_LENS_PER_PAPER) break;
  }
  return selected;
}

/**
 * Pre-exam voluntary "Solo Flight" timed rehearsal without AI assistance.
 * Blocked during carePause or tired night so well-being guardrails always hold.
 */
export function createSoloFlightSession(input: {
  readonly domain: string;
  readonly durationMinutes: number;
  readonly nowIso: string;
  readonly guard: AutonomyGuardState;
}): SoloFlightSession {
  if (input.guard.carePaused) {
    return {
      active: false,
      domain: input.domain,
      durationMinutes: input.durationMinutes,
      startedAt: null,
      assistantMuted: false,
      exitActionLabel: '随时切回陪伴',
      blockedReason: 'care_paused',
    };
  }
  if (input.guard.localHour >= TIRED_NIGHT_START_HOUR || input.guard.localHour < TIRED_NIGHT_END_HOUR) {
    return {
      active: false,
      domain: input.domain,
      durationMinutes: input.durationMinutes,
      startedAt: null,
      assistantMuted: false,
      exitActionLabel: '随时切回陪伴',
      blockedReason: 'tired_night',
    };
  }
  return {
    active: true,
    domain: input.domain,
    durationMinutes: Math.max(5, Math.min(180, Math.round(input.durationMinutes))),
    startedAt: input.nowIso,
    assistantMuted: true,
    exitActionLabel: '随时切回陪伴',
    blockedReason: null,
  };
}

/**
 * Invisible metacognitive calibration: zero confidence sliders; quietly compares
 * "我已经会了" taps against subsequent natural independent attempt accuracy.
 */
export function calibrateMetacognitionSilently(
  events: readonly MetacognitiveEvent[],
): MetacognitiveCalibration {
  const claimed = events.filter(item => item.claimedMastered);
  if (claimed.length < 3) {
    return {
      bucket: 'insufficient_data',
      sampleCount: claimed.length,
      usesSliders: false,
      internalNote: '自然独立样本不足，保持安静观察。',
    };
  }
  const hitRate = claimed.filter(item => item.nextIndependentCorrect).length / claimed.length;
  if (hitRate >= 0.75) {
    return {
      bucket: 'well_calibrated',
      sampleCount: claimed.length,
      usesSliders: false,
      internalNote: '体感掌握与后续独立命中基本一致。',
    };
  }
  if (hitRate < 0.5) {
    return {
      bucket: 'mild_overconfidence',
      sampleCount: claimed.length,
      usesSliders: false,
      internalNote: '点完“已会”后的首次独立上手容易掉步，可温和补一次简短落地例。',
    };
  }
  return {
    bucket: 'underconfident',
    sampleCount: claimed.length,
    usesSliders: false,
    internalNote: '核心思路已通，细节偶有波动，无需加压。',
  };
}

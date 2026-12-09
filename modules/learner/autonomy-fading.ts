export const autonomyReadinessLevels = ['full_support', 'guided_fade', 'craft_first', 'solo_ready'] as const;
export type AutonomyReadiness = (typeof autonomyReadinessLevels)[number];
export const scaffoldLevels = ['guided', 'minimal_nudge', 'independent_check'] as const;
export type ScaffoldLevel = (typeof scaffoldLevels)[number];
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
export type SafetyFallbackReason = 'tired_night' | 'pre_exam_48h' | 'care_paused' | 'friction_signal' | 'failure_slope' | 'learner_override';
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
export type MetacognitiveEvent = { readonly claimedMastered: boolean; readonly nextIndependentCorrect: boolean };
export type MetacognitiveCalibration = {
  readonly bucket: 'well_calibrated' | 'mild_overconfidence' | 'underconfident' | 'insufficient_data';
  readonly sampleCount: number;
  readonly usesSliders: false;
  readonly internalNote: string;
};

const READINESS_META: Readonly<Record<AutonomyReadiness, { readonly scaffold: ScaffoldLevel; readonly label: string }>> = {
  full_support: { scaffold: 'guided', label: '全托陪伴' },
  guided_fade: { scaffold: 'guided', label: '轻步带练' },
  craft_first: { scaffold: 'minimal_nudge', label: '先用自己的手艺单' },
  solo_ready: { scaffold: 'independent_check', label: '可独立核验' },
};
const CHEAP_SET = new Set<string>(CHEAP_SELF_CHECK_KINDS);
const isTiredNight = (hour: number) => hour >= 21.5 || hour < 5;

function detectSafetyFallback(guard: AutonomyGuardState): SafetyFallbackReason | null {
  if (guard.carePaused) return 'care_paused';
  if (isTiredNight(guard.localHour)) return 'tired_night';
  if (guard.hoursToExam != null && guard.hoursToExam <= 48) return 'pre_exam_48h';
  if (guard.frictionSignalActive) return 'friction_signal';
  if ((guard.consecutiveFailures ?? 0) >= 2) return 'failure_slope';
  return null;
}

/** Implicit read-only per-domain autonomy readiness derivation with automatic safety fallbacks. */
export function deriveAutonomyReadiness(
  stats: DomainAutonomyStats,
  guard: AutonomyGuardState,
  learnerOverride: LearnerAutonomyOverride = 'auto',
): AutonomyFadingDecision {
  const overriddenByLearner = learnerOverride === 'full_support';
  const safetyFallbackReason = overriddenByLearner ? 'learner_override' : detectSafetyFallback(guard);
  const readiness: AutonomyReadiness = safetyFallbackReason
    ? 'full_support'
    : stats.independentSolveStreak >= 5 && stats.recentIndependentAccuracy >= 0.85 && stats.recentAttemptCount >= 6
      ? 'solo_ready'
      : stats.independentSolveStreak >= 3 && stats.recentIndependentAccuracy >= 0.75 && stats.craftCardTactics.length > 0
        ? 'craft_first'
        : stats.independentSolveStreak >= 2 && stats.recentIndependentAccuracy >= 0.65
          ? 'guided_fade'
          : 'full_support';
  return {
    domain: stats.domain,
    readiness,
    scaffoldLevel: READINESS_META[readiness].scaffold,
    showNumericScore: false,
    calmLabel: READINESS_META[readiness].label,
    safetyFallbackReason,
    overriddenByLearner,
  };
}

const FRUSTRATION_PHRASES = ['算了', '好烦', '看不懂', '不想猜了', '脑子转不动了'] as const;
export type DialogueMicroSignals = Readonly<{
  isScratching?: boolean; draftRevisionCount?: number; thinkingPauseMs?: number; sameProblemStuckRounds?: number; frustrationCue?: string;
}>;
export type DialoguePacingMode = 'leave_space' | 'stop_grilling_anchor' | 'gentle_probe' | 'free_coexplore';
export type DialoguePacingDecision = Readonly<{
  mode: DialoguePacingMode; readonlySummary: string; muteThisTurn: boolean; pacingDirective: string;
}>;
const PACING_SUMMARIES: Readonly<Record<DialoguePacingMode, string>> = {
  leave_space: '你正在写，我先不出声。',
  stop_grilling_anchor: '先不追问了，给你一个直观的锚点。',
  gentle_probe: '按平常的节奏，轻轻问一句。',
  free_coexplore: '放开聊，一起把想法推到底。',
};
const PACING_DIRECTIVES: Readonly<Record<DialoguePacingMode, string>> = {
  leave_space: '留白：学习者在写或在想，静默，不问「还在吗」',
  stop_grilling_anchor: '停追问：先半句稳节奏，再给 1 个直观锚点，不泄题',
  gentle_probe: '微问：最多 1 个能区分方法的小问题',
  free_coexplore: '共探：解除追问束缚，平等推演，不计应试掌握度',
};
/** Compact tag used when the B1 line has no room for the full directive (e.g. a legacy style + long note). */
const PACING_LABELS: Readonly<Record<DialoguePacingMode, string>> = {
  leave_space: '留白', stop_grilling_anchor: '停追问给锚点', gentle_probe: '微问', free_coexplore: '自由共探',
};
const SCRATCH_DRAFT_REVISION_BURST = 3;
const THINKING_PAUSE_MS = 2500;
const THINKING_PAUSE_MAX_MS = 90_000;

const hasFrustrationCue = (text: string) => {
  const clean = text.replace(/\p{Cf}/gu, '').trim();
  return clean.length <= 40 && FRUSTRATION_PHRASES.some(phrase => clean.includes(phrase));
};
const writingActive = (signals: DialogueMicroSignals) =>
  signals.isScratching === true || (signals.draftRevisionCount ?? 0) >= SCRATCH_DRAFT_REVISION_BURST
  || (signals.thinkingPauseMs !== undefined && signals.thinkingPauseMs >= THINKING_PAUSE_MS && signals.thinkingPauseMs < THINKING_PAUSE_MAX_MS);

export const dialoguePacingLabel = (mode: DialoguePacingMode): string => PACING_LABELS[mode];
/** 0-LLM four-state pacing: frustration/stuck → stop grilling; curiosity → co-explore; writing → leave space; default gentle probe. */export function deriveDialoguePacingMode(
  autonomyDecision: Pick<AutonomyFadingDecision, 'safetyFallbackReason' | 'overriddenByLearner'>,
  microSignals: DialogueMicroSignals = {},
  isCuriosityBoundary = false,
): DialoguePacingDecision {
  const frustrated = typeof microSignals.frustrationCue === 'string' && hasFrustrationCue(microSignals.frustrationCue);
  const stuck = (microSignals.sameProblemStuckRounds ?? 0) >= 2;
  const guarded = autonomyDecision.safetyFallbackReason !== null || autonomyDecision.overriddenByLearner;
  const mode: DialoguePacingMode = frustrated || stuck || guarded ? 'stop_grilling_anchor'
    : isCuriosityBoundary ? 'free_coexplore' : writingActive(microSignals) ? 'leave_space' : 'gentle_probe';
  return {
    mode,
    readonlySummary: PACING_SUMMARIES[mode],
    muteThisTurn: mode === 'leave_space',
    pacingDirective: PACING_DIRECTIVES[mode],
  };
}

export function buildCraftFirstHelpSlice(decision: AutonomyFadingDecision, craftCardTactics: readonly string[]): CraftFirstHelpSlice {
  const tactic = craftCardTactics.map(item => item.trim()).find(Boolean) ?? null;
  const enabled = tactic !== null && (decision.readiness === 'craft_first' || decision.readiness === 'solo_ready');
  return {
    enabled,
    tactic: enabled ? tactic : null,
    prompt: enabled ? `先试试你手艺单里这一招：「${tactic}」` : '这一步我陪你直接拆开来看。',
    escapeActionLabel: '试过了，讲下一步',
    zeroPenalty: true,
  };
}

export function selectSelfCheckLensItems(flaws: readonly SelfCheckFlawInput[]): readonly SelfCheckLensCard[] {
  return flaws
    .filter(flaw => CHEAP_SET.has(flaw.kind))
    .slice(0, 2)
    .map(flaw => ({
      id: flaw.id,
      kind: flaw.kind as CheapSelfCheckKind,
      location: flaw.location,
      veiledPrompt: `15 秒自检镜头（${flaw.location}）：${flaw.promptHint}`,
      durationSeconds: 15,
      revealActionLabel: '直接看批改',
      zeroPenalty: true,
    }));
}

export function createSoloFlightSession(input: {
  readonly domain: string;
  readonly durationMinutes: number;
  readonly nowIso: string;
  readonly guard: AutonomyGuardState;
}): SoloFlightSession {
  const blockedReason: SafetyFallbackReason | null = input.guard.carePaused
    ? 'care_paused'
    : isTiredNight(input.guard.localHour) ? 'tired_night' : null;
  if (blockedReason) {
    return { active: false, domain: input.domain, durationMinutes: input.durationMinutes, startedAt: null, assistantMuted: false, exitActionLabel: '随时切回陪伴', blockedReason };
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

export function calibrateMetacognitionSilently(events: readonly MetacognitiveEvent[]): MetacognitiveCalibration {
  const claimed = events.filter(item => item.claimedMastered);
  const sampleCount = claimed.length;
  if (sampleCount < 3) {
    return { bucket: 'insufficient_data', sampleCount, usesSliders: false, internalNote: '自然独立样本不足，保持安静观察。' };
  }
  const hitRate = claimed.filter(item => item.nextIndependentCorrect).length / sampleCount;
  const [bucket, internalNote] = hitRate >= 0.75
    ? (['well_calibrated', '体感掌握与后续独立命中基本一致。'] as const)
    : hitRate < 0.5
      ? (['mild_overconfidence', '点完“已会”后的首次独立上手容易掉步，可温和补一次简短落地例。'] as const)
      : (['underconfident', '核心思路已通，细节偶有波动，无需加压。'] as const);
  return { bucket, sampleCount, usesSliders: false, internalNote };
}

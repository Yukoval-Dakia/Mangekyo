import type { AutonomyFadingDecision } from './autonomy-fading.ts';

const FRUSTRATION_PHRASES = ['算了', '好烦', '看不懂', '不想猜了', '脑子转不动了'] as const;
const PACING_SUMMARIES = {
  leave_space: '你正在写，我先不出声。',
  stop_grilling_anchor: '先不追问了，给你一个直观的锚点。',
  gentle_probe: '按平常的节奏，轻轻问一句。',
  free_coexplore: '放开聊，一起把想法推到底。',
} as const;
const PACING_DIRECTIVES = {
  leave_space: '留白：学习者在写或在想，静默，不问「还在吗」',
  stop_grilling_anchor: '停追问：先稳住节奏，再给 1 个直观锚点，不泄题',
  gentle_probe: '微问：最多 1 个能区分方法的小问题',
  free_coexplore: '共探：解除追问束缚，平等推演，不计应试掌握度',
} as const;
const PACING_LABELS = {
  leave_space: '留白', stop_grilling_anchor: '停追问给锚点', gentle_probe: '微问', free_coexplore: '自由共探',
} as const;
const SCRATCH_DRAFT_REVISION_BURST = 3;
const THINKING_PAUSE_MS = 2_500;
const THINKING_PAUSE_MAX_MS = 90_000;

export type DialogueMicroSignals = Readonly<{
  readonly isScratching?: boolean;
  readonly draftRevisionCount?: number;
  readonly thinkingPauseMs?: number;
  readonly sameProblemStuckRounds?: number;
  readonly frustrationCue?: string;
}>;
export type DialoguePacingMode = keyof typeof PACING_SUMMARIES;
export type DialoguePacingDecision = Readonly<{
  readonly mode: DialoguePacingMode;
  readonly readonlySummary: string;
  readonly muteThisTurn: boolean;
  readonly pacingDirective: string;
}>;

const hasFrustrationCue = (text: string): boolean => {
  const clean = text.replace(/\p{Cf}/gu, '').trim();
  return clean.length <= 40 && FRUSTRATION_PHRASES.some(phrase => clean.includes(phrase));
};

const writingActive = (signals: DialogueMicroSignals): boolean =>
  signals.isScratching === true || (signals.draftRevisionCount ?? 0) >= SCRATCH_DRAFT_REVISION_BURST ||
  (signals.thinkingPauseMs !== undefined && signals.thinkingPauseMs >= THINKING_PAUSE_MS &&
    signals.thinkingPauseMs < THINKING_PAUSE_MAX_MS);

export const dialoguePacingLabel = (mode: DialoguePacingMode): string => PACING_LABELS[mode];

/** Pure four-state pacing. Only scalar signals are accepted, so draft text cannot enter the result. */
export function deriveDialoguePacingMode(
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

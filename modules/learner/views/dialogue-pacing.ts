import { DIALOGUE_PACING, isDialogueWritingActive, type DialogueWritingSignals } from '@mangekyo/contracts';
import type { AutonomyFadingDecision } from './autonomy-fading.ts';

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

export type DialogueExplorationEntry = 'standard' | 'curiosity_drawer';
export type DialogueQuestionType = 'standard' | 'hypothesis_boundary' | 'not_understood';
export type DialogueFrustrationSignal = 'none' | 'explicit';

export type DialogueMicroSignals = Partial<DialogueWritingSignals> & Readonly<{
  readonly sameProblemStuckRounds?: number;
  readonly explorationEntry?: DialogueExplorationEntry;
  readonly questionType?: DialogueQuestionType;
  readonly frustrationSignal?: DialogueFrustrationSignal;
}>;
export type DialoguePacingMode = keyof typeof PACING_SUMMARIES;
export type DialoguePacingDecision = Readonly<{
  readonly mode: DialoguePacingMode;
  readonly readonlySummary: string;
  readonly muteThisTurn: boolean;
  readonly pacingDirective: string;
}>;

export const dialoguePacingLabel = (mode: DialoguePacingMode): string => PACING_LABELS[mode];

/** Pure four-state pacing from structured signals only. Free-text question content never enters pacing. */
export function deriveDialoguePacingMode(
  autonomyDecision: Pick<AutonomyFadingDecision, 'safetyFallbackReason' | 'overriddenByLearner'>,
  microSignals: DialogueMicroSignals = {},
): DialoguePacingDecision {
  const frustrated = microSignals.frustrationSignal === 'explicit';
  const notUnderstood = microSignals.questionType === 'not_understood';
  const stuck = (microSignals.sameProblemStuckRounds ?? 0) >= DIALOGUE_PACING.stuckRounds;
  const guarded = autonomyDecision.safetyFallbackReason !== null || autonomyDecision.overriddenByLearner;
  const coexplore = microSignals.explorationEntry === 'curiosity_drawer' ||
    microSignals.questionType === 'hypothesis_boundary';
  const mode: DialoguePacingMode = frustrated || notUnderstood || stuck || guarded ? 'stop_grilling_anchor'
    : coexplore ? 'free_coexplore' : isDialogueWritingActive(microSignals) ? 'leave_space' : 'gentle_probe';
  return {
    mode,
    readonlySummary: PACING_SUMMARIES[mode],
    muteThisTurn: mode === 'leave_space',
    pacingDirective: PACING_DIRECTIVES[mode],
  };
}

import {
  calibrateMetacognitionSilently, detectSafetyFallback, type AutonomyGuardState, type MetacognitiveEvent,
} from './autonomy-fading.ts';

export type CalibrationInput = {
  readonly guard: AutonomyGuardState;
  readonly topicIds: readonly string[];
  readonly masteryIllusionAlerts: readonly { readonly conceptId?: string }[];
  readonly metacognitiveEvents: readonly MetacognitiveEvent[];
  readonly independentTransferSolved: boolean;
};

export function epistemicCheckNeeded(input: CalibrationInput): boolean {
  if (detectSafetyFallback(input.guard) || input.independentTransferSolved) return false;
  return input.masteryIllusionAlerts.some(alert => alert.conceptId !== undefined && input.topicIds.includes(alert.conceptId)) ||
    calibrateMetacognitionSilently(input.metacognitiveEvents).bucket === 'mild_overconfidence';
}

import {
  calibrateMetacognitionSilently, detectSafetyFallback, type AutonomyGuardState, type MetacognitiveEvent,
} from './autonomy-fading.ts';

export type ProbeOutcome = 'skipped_probe' | 'confirmed' | 'stuck';

export type CalibrationInput = {
  readonly prematureClosure: boolean;
  readonly guard: AutonomyGuardState;
  readonly topicIds: readonly string[];
  readonly masteryIllusionAlerts: readonly { readonly conceptId?: string }[];
  readonly metacognitiveEvents: readonly MetacognitiveEvent[];
  readonly factualConflict: boolean;
  readonly independentTransferSolved: boolean;
  /** Newest first, from the authorized conversation only. Skipping is never evidence of failure. */
  readonly outcomes: readonly ProbeOutcome[];
};

export function epistemicCheckNeeded(input: CalibrationInput): boolean {
  if (!input.prematureClosure || detectSafetyFallback(input.guard) || input.independentTransferSolved) return false;
  const { outcomes, metacognitiveEvents, topicIds } = input;
  const events = outcomes.flatMap(result => result === 'skipped_probe' ? [] : [{
    claimedMastered: true, nextIndependentCorrect: result === 'confirmed',
  }]);
  return input.factualConflict ||
    input.masteryIllusionAlerts.some(alert => alert.conceptId !== undefined && topicIds.includes(alert.conceptId)) ||
    calibrateMetacognitionSilently([...events, ...metacognitiveEvents]).bucket === 'mild_overconfidence';
}

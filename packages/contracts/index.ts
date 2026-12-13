export type * from './primitives.ts';
export * from './tool-error.ts';
export type * from './pipeline.ts';
export type * from './wire.ts';
export * from './presentation.ts';
export * from './learner-context.ts';
export type * from './faculty-flywheel.ts';
export * from './answer-control.ts';
export * from './skill-spec.ts';
export * from './agent-harness.ts';
export * from './source-ref.ts';
export * from './recall.ts';

// Web counts local edits for silence, while the host sees only submitted revisions.
export const DIALOGUE_PACING = {
  revisionBurst: 3,
  maxDraftRevisions: 10_000,
  pauseStartMs: 2_500,
  pauseEndMs: 90_000,
  stuckRounds: 2,
} as const;

export type DialogueWritingSignals = {
  readonly isScratching: boolean;
  readonly draftRevisionCount: number;
  readonly thinkingPauseMs: number;
};

export function isDialogueWritingActive(signals: Partial<DialogueWritingSignals>): boolean {
  const pause = signals.thinkingPauseMs ?? 0;
  return signals.isScratching === true || (signals.draftRevisionCount ?? 0) >= DIALOGUE_PACING.revisionBurst ||
    (pause >= DIALOGUE_PACING.pauseStartMs && pause < DIALOGUE_PACING.pauseEndMs);
}

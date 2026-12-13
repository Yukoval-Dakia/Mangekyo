import { requireObj } from '../facts/shared/values.ts';
import { dreamingRecord } from '../facts/research/dreaming.ts';

export const dreamingOutcomeType = 'companion.dreamingOutcome';
export const recordDreamingOutcomeCommand = 'companion.recordDreamingOutcome';
export const MAX_DREAMING_OUTCOME_WINDOW = 40;

export type DreamingOutcomeRecord = NonNullable<ReturnType<typeof dreamingRecord>>;
export type DreamingOutcomeState = { readonly outcomes: readonly DreamingOutcomeRecord[]; readonly outcomeVersion: 1 };

export function dreamingOutcomeState(value: unknown): DreamingOutcomeState {
  const raw = requireObj(value, 'Dreaming 状态格式无效。');
  const outcomes = Array.isArray(raw.outcomes)
    ? raw.outcomes.slice(-MAX_DREAMING_OUTCOME_WINDOW).flatMap(item => {
      const parsed = typeof item === 'object' && item !== null ? dreamingRecord(item as Record<string, unknown>) : null;
      return parsed ? [parsed] : [];
    }) : [];
  return { outcomes, outcomeVersion: 1 };
}

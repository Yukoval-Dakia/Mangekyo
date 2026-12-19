import { defineSlot } from '@mangekyo/kernel';
import { misconceptionStateType, isMisconceptionStateValue } from '../views/misconception-state.ts';
import { misconceptionPatternType } from '../views/misconception-pattern.ts';

export default defineSlot({
  type: misconceptionStateType,
  key: (input: { patternId: string }) => input.patternId,
  triggers: [
    { kind: 'fact', factType: misconceptionPatternType }, { kind: 'fact', factType: 'learner.misconception' },
    { kind: 'slot', slotType: 'learner.modelCompetition' },
  ],
  policy: 'lazy',
  accept(_ctx, candidate) {
    return candidate.kind === 'unknown' || isMisconceptionStateValue(candidate.value)
      ? { ok: true } : { ok: false, reason: 'learner.misconceptionState requires a bounded state projection' };
  },
});

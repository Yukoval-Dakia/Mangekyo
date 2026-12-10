import { defineSlot } from '@mangekyo/kernel';
import {
  isModelCompetitionOutput,
  modelCompetitionType,
  type ModelCompetitionKeyInput,
} from '../views/model-competition.ts';

export type { ModelCompetitionKeyInput, ModelCompetitionValue } from '../views/model-competition.ts';

export default defineSlot({
  type: modelCompetitionType,
  key: (input: ModelCompetitionKeyInput) => input.conceptId,
  triggers: [{ kind: 'fact', factType: 'activity.workbookAttempt' }],
  policy: 'lazy',
  accept(_ctx, candidate) {
    if (candidate.kind === 'unknown') return { ok: true };
    return isModelCompetitionOutput(candidate.value)
      ? { ok: true }
      : { ok: false, reason: 'learner.modelCompetition requires valid bounded 3-tier SPRT output' };
  },
});

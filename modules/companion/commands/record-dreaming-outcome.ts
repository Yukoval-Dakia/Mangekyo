import { defineCommand, factId, isFactNotFound, type FactWrite } from '@mangekyo/kernel';
import {
  appendDreamingOutcome, dreamingOutcomeState, dreamingOutcomeType, parseRecordDreamingOutcomeInput, recordDreamingOutcomeCommand, serializeDreamingOutcomeState,
  type DreamingOutcomeState,
} from '../views/dreaming-outcome.ts';
import { researchPurpose } from '../views/research.ts';

/** Append one settled cycle outcome; read-modify-write under the learner lock keeps the window monotonic. */
export default defineCommand({
  type: recordDreamingOutcomeCommand,
  destructive: false,
  schema: { parse: parseRecordDreamingOutcomeInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    let current: DreamingOutcomeState = { outcomes: [], outcomeVersion: 1 };
    let existingRev = null;
    try {
      const fact = await ctx.read.fact(factId(input.id), { mode: 'following' });
      if (fact.type !== dreamingOutcomeType) throw new Error('Dreaming 状态标识被其他对象占用。');
      current = dreamingOutcomeState(fact.value);
      existingRev = fact.ref.rev;
    } catch (error) {
      if (!isFactNotFound(error)) throw error;
    }
    const next = appendDreamingOutcome(current, input.record);
    if (existingRev === null) {
      return [{
        kind: 'create',
        id: factId(input.id),
        factType: dreamingOutcomeType,
        purpose: ['storage', researchPurpose],
        data: serializeDreamingOutcomeState(next),
      }];
    }
    return [{
      kind: 'revise',
      id: factId(input.id),
      expectedRev: existingRev,
      data: serializeDreamingOutcomeState(next),
    }];
  },
});

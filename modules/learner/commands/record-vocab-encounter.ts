import { defineCommand, isFactNotFound, isFactReadDenied, type FactWrite } from '@mangekyo/kernel';
import { recordVocabEncounterCommand, vocabEncounterId, vocabEncounterInput, vocabEncounterType } from '../views/vocab-encounter.ts';
const missing = (error: unknown) => {
  if (isFactNotFound(error)) return undefined;
  if (isFactReadDenied(error) && error.reason === 'retracted') return undefined;
  throw error;
};
export default defineCommand({
  type: recordVocabEncounterCommand, destructive: true, requiredPurpose: 'teaching',
  schema: { parse: vocabEncounterInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const id = vocabEncounterId(input.requestKey);
    const existing = await ctx.read.fact(id, { mode: 'following' }).catch(missing);
    if (existing) {
      if (existing.type !== vocabEncounterType) throw new Error('记忆记录类型不符。');
      return [];
    }
    const { requestKey: _requestKey, ...encounter } = input;
    return [{ kind: 'create', id, factType: vocabEncounterType, data: encounter, purpose: ['teaching'] }];
  },
});

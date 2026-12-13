import { defineCommand, isFactNotFound, isFactReadDenied, type FactWrite } from '@mangekyo/kernel';
import { vocabEncounter } from '../facts/vocabulary/encounter.ts';
import { recordVocabEncounterCommand, vocabEncounterId, vocabEncounterType } from '../views/vocab-encounter.ts';

function vocabEncounterInput(input: unknown) {
  const encounter = vocabEncounter(input);
  const { requestKey } = input as { requestKey?: unknown };
  if (typeof requestKey !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(requestKey)) throw new Error('这次操作无效，请重试。');
  return { ...encounter, requestKey };
}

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

import { defineCommand, isFactNotFound, isFactReadDenied, type FactWrite } from '@mangekyo/kernel';
import { advanceVocabSchedule, parseVocabScheduleExtras, vocabScheduleId, vocabScheduleType } from '../memorize-schedule.ts';
import { recordVocabEncounterCommand, vocabEncounterId, vocabEncounterInput, vocabEncounterType, vocabSchedule } from '../vocab-encounter.ts';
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
    const scheduleId = vocabScheduleId(input.key);
    const current = await ctx.read.fact(scheduleId, { mode: 'following' }).catch(missing);
    if (current && current.type !== vocabScheduleType) throw new Error('记忆排程类型不符。');
    const { requestKey: _requestKey, ...encounter } = input;
    const prev = current ? { ...vocabSchedule(current.value), ...parseVocabScheduleExtras(current.value) } : undefined;
    const next = advanceVocabSchedule(prev, { key: input.key, lang: input.lang, day: input.day }, input.signal, input.createdAt);
    return [
      { kind: 'create', id, factType: vocabEncounterType, data: encounter, purpose: ['teaching'] },
      current ? { kind: 'correct', id: scheduleId, expectedRev: current.ref.rev, data: next }
        : { kind: 'create', id: scheduleId, factType: vocabScheduleType, data: next, purpose: ['teaching'] },
    ];
  },
});

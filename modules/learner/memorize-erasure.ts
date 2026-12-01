import { listFactIds, type ReadTransaction } from '@mangekyo/kernel';
import { declareVocabCueCommand, vocabCueType } from './vocab-cue.ts';
import { completeVocabRehearsal, vocabRehearsalType } from './vocab-rehearsal.ts';
import { markStudyText, studyMarkType, withdrawStudyMark } from './study-mark.ts';

/** D06：交入材料永久删除时，关联的背诵/标词事实与命令载荷全部纳入擦除集合。 */
export async function memorizeErasurePlan(tx: ReadTransaction, materialId: string) {
  const ids = await listFactIds(tx, {
    types: [vocabCueType, vocabRehearsalType, studyMarkType], jsonField: ['materialId', materialId],
    includeRetracted: true, matchHistoricalRevisions: true,
  });
  return { ids, commandTypes: [declareVocabCueCommand, completeVocabRehearsal, markStudyText, withdrawStudyMark, 'learner.completeStudyMark'] as const };
}

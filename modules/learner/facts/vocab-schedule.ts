import { defineFact } from '@mangekyo/kernel';
import { parseVocabScheduleExtras, vocabScheduleType, type VocabScheduleState } from '../memorize-schedule.ts';
import { vocabSchedule } from '../vocab-encounter.ts';

export default defineFact({
  type: vocabScheduleType,
  schema: { parse: (input: unknown): VocabScheduleState => ({ ...vocabSchedule(input), ...parseVocabScheduleExtras(input) }) },
});

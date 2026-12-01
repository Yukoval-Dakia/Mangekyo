import { defineFact } from '@mangekyo/kernel';
import { vocabScheduleType } from '../memorize-schedule.ts';
import { vocabSchedule } from '../vocab-encounter.ts';

export default defineFact({ type: vocabScheduleType, schema: { parse: vocabSchedule } });

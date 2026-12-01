import { defineFact } from '@mangekyo/kernel';
import { vocabRehearsal, vocabRehearsalType } from '../vocab-rehearsal.ts';

export default defineFact({ type: vocabRehearsalType, schema: { parse: vocabRehearsal } });

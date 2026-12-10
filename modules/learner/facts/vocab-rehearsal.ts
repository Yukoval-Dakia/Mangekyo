import { defineFact } from '@mangekyo/kernel';
import { vocabRehearsal, vocabRehearsalType } from '../views/vocab-rehearsal.ts';

export default defineFact({ type: vocabRehearsalType, schema: { parse: vocabRehearsal } });

import { defineFact } from '@mangekyo/kernel';
import { vocabRehearsal } from './vocabulary/rehearsal.ts';
import { vocabRehearsalType } from '../views/vocab-rehearsal.ts';

export default defineFact({ type: vocabRehearsalType, schema: { parse: vocabRehearsal } });

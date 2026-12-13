import { defineFact } from '@mangekyo/kernel';
import { vocabEncounter } from './vocabulary/encounter.ts';
import { vocabEncounterType } from '../views/vocab-encounter.ts';

export default defineFact({ type: vocabEncounterType, schema: { parse: vocabEncounter } });

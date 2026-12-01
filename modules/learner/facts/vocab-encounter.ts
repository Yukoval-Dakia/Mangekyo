import { defineFact } from '@mangekyo/kernel';
import { vocabEncounter, vocabEncounterType } from '../vocab-encounter.ts';

export default defineFact({ type: vocabEncounterType, schema: { parse: vocabEncounter } });

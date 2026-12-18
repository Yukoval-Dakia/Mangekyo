import { defineFact } from '@mangekyo/kernel';
import { misconceptionPatternType, parseMisconceptionPattern } from '../views/misconception-pattern.ts';

export default defineFact({ type: misconceptionPatternType, schema: { parse: parseMisconceptionPattern } });

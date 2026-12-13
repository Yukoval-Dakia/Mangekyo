import { defineFact } from '@mangekyo/kernel';
import { contribution, misconceptionType } from '../views/misconception.ts';

export default defineFact({ type: misconceptionType, schema: { parse: contribution } });

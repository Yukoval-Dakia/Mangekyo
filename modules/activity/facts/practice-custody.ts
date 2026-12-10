import { defineFact } from '@mangekyo/kernel';
import { practiceCustody, practiceCustodyType } from '../views/practice-custody-values.ts';

export default defineFact({ type: practiceCustodyType, schema: { parse: practiceCustody } });

import { defineFact } from '@mangekyo/kernel';
import { posttestSubmissionType } from '../views/workbook-reference-values.ts';
import attempt from './workbook-attempt.ts';

export default defineFact({ type: posttestSubmissionType, schema: attempt.schema });

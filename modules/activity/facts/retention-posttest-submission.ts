import { defineFact } from '@mangekyo/kernel';
import { posttestSubmissionType } from '../views/retention-posttest.ts';
import { workbookAttempt } from '../views/workbook-values.ts';

export default defineFact({ type: posttestSubmissionType, schema: { parse: workbookAttempt } });

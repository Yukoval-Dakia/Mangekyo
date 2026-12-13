import { defineFact } from '@mangekyo/kernel';
import { recallSubmission } from './recall/values.ts';
import { recallSubmissionType } from '../views/recall-values.ts';

export default defineFact({ type: recallSubmissionType, schema: { parse: recallSubmission } });

import { defineFact } from '@mangekyo/kernel';
import { workbookSelfEvaluation } from './workbook/self-evaluation.ts';
import { workbookSelfEvaluationType } from '../views/workbook-review-values.ts';

export default defineFact({ type: workbookSelfEvaluationType, schema: { parse: workbookSelfEvaluation } });

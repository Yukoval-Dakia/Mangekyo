import { defineFact } from '@mangekyo/kernel';
import { workbookSelfEvaluation, workbookSelfEvaluationType } from '../views/workbook-review-values.ts';

export default defineFact({ type: workbookSelfEvaluationType, schema: { parse: workbookSelfEvaluation } });

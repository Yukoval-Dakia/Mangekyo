import { defineFact } from '@mangekyo/kernel';
import { workbookGradeAppeal, workbookGradeAppealType } from '../workbook-review-values.ts';

export default defineFact({ type: workbookGradeAppealType, schema: { parse: workbookGradeAppeal } });

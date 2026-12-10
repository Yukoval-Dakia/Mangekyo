import { defineFact } from '@mangekyo/kernel';
import { workbookGradeAppealType } from '../views/workbook-review-values.ts';
import { workbookGradeAppeal } from '../views/workbook-appeal-evaluation.ts';

export default defineFact({ type: workbookGradeAppealType, schema: { parse: workbookGradeAppeal } });

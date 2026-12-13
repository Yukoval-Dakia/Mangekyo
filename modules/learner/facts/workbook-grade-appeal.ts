import { defineFact } from '@mangekyo/kernel';
import { workbookGradeAppealType } from '../views/workbook-review-values.ts';
import { workbookGradeAppeal } from './workbook/appeal.ts';

export default defineFact({ type: workbookGradeAppealType, schema: { parse: workbookGradeAppeal } });

import { defineFact } from '@mangekyo/kernel';
import { workbookAppealGrade, workbookAppealGradeType } from '../workbook-appeal-grade.ts';

export default defineFact({ type: workbookAppealGradeType, schema: { parse: workbookAppealGrade } });

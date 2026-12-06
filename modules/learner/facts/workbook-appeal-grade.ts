import { defineFact } from '@mangekyo/kernel';
import { workbookAppealGrade, workbookAppealGradeType } from '../views/workbook-appeal-grade.ts';

export default defineFact({ type: workbookAppealGradeType, schema: { parse: workbookAppealGrade } });

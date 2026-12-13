import { defineFact } from '@mangekyo/kernel';
import { workbookAppealGrade } from './workbook/appeal.ts';
import { workbookAppealGradeType } from '../views/workbook-appeal-grade.ts';

export default defineFact({ type: workbookAppealGradeType, schema: { parse: workbookAppealGrade } });

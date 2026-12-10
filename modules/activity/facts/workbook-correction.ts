import { defineFact } from '@mangekyo/kernel';
import { workbookCorrection, workbookCorrectionType } from '../views/workbook-correction-values.ts';

export default defineFact({ type: workbookCorrectionType, schema: { parse: workbookCorrection } });

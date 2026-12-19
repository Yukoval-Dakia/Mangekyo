import { defineFact } from '@mangekyo/kernel';
import { presentationFact, workbookPresentationType } from '../views/workbook-presentation-values.ts';

export default defineFact({ type: workbookPresentationType, schema: { parse: presentationFact } });

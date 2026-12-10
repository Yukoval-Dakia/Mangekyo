import { defineFact } from '@mangekyo/kernel';
import { workbookPresentation, workbookPresentationType } from '../views/workbook-presentation-values.ts';

export default defineFact({ type: workbookPresentationType, schema: { parse: workbookPresentation } });

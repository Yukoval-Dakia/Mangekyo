import { defineFact } from '@mangekyo/kernel';
import { externalSelectionType } from '../views/external-selection.ts';
import { selectionValue } from './external/selection.ts';

export default defineFact({ type: externalSelectionType, schema: { parse: selectionValue } });

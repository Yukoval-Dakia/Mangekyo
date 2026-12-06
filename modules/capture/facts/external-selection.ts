import { defineFact } from '@mangekyo/kernel';
import { externalSelectionType, selectionValue } from '../external-selection.ts';

export default defineFact({ type: externalSelectionType, schema: { parse: selectionValue } });

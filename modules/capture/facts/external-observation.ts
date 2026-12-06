import { defineFact } from '@mangekyo/kernel';
import { externalResourceObservation, externalResourceObservationType } from '../external-observation.ts';

export default defineFact({ type: externalResourceObservationType, schema: { parse: externalResourceObservation } });

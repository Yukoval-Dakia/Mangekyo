import { defineFact } from '@mangekyo/kernel';
import { externalResourceObservation } from './external/observation.ts';
import { externalResourceObservationType } from '../views/external-observation.ts';

export default defineFact({ type: externalResourceObservationType, schema: { parse: externalResourceObservation } });

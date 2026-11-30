import { defineFact } from '@mangekyo/kernel';
import { shadowObservation, shadowObservationType } from '../shadow-observation.ts';

export default defineFact({
  type: shadowObservationType,
  schema: { parse: shadowObservation },
  correctableFields: () => ['/note'],
});

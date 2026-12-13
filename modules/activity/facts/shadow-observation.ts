import { defineFact } from '@mangekyo/kernel';
import { shadowObservation, shadowObservationType } from '../views/shadow-observation-values.ts';

export default defineFact({
  type: shadowObservationType,
  schema: { parse: shadowObservation },
  correctableFields: () => ['/note', '/selfAssessment'],
});

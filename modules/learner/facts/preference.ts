import { defineFact } from '@mangekyo/kernel';
import { learnerPreference, learnerPreferenceType } from '../views/preference-values.ts';

export default defineFact({
  type: learnerPreferenceType,
  schema: { parse: learnerPreference },
  correctableFields: () => ['/text', '/tags', '/scope'],
});

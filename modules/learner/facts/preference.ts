import { defineFact } from '@mangekyo/kernel';
import { learnerPreference } from './preference/values.ts';
import { learnerPreferenceType } from '../views/understanding.ts';

export default defineFact({
  type: learnerPreferenceType,
  schema: { parse: learnerPreference },
  correctableFields: () => ['/text', '/tags', '/scope', '/signals'],
});

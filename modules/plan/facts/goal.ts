import { defineFact } from '@mangekyo/kernel';
import { goalType, studyGoal } from '../views/goal-values.ts';

export default defineFact({
  type: goalType,
  schema: { parse: studyGoal },
  correctableFields: () => ['/status'],
});

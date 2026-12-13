import { defineFact } from '@mangekyo/kernel';
import { studyGoal } from './goal/value.ts';

export default defineFact({
  type: 'activity.studyGoal',
  schema: { parse: studyGoal },
  correctableFields: () => ['/status'],
});

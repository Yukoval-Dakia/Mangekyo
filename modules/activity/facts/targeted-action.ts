import { defineFact } from '@mangekyo/kernel';
import { targetedAction, targetedActionType } from '../views/targeted-action-values.ts';

export default defineFact({
  type: targetedActionType,
  schema: { parse: targetedAction },
  correctableFields: () => ['/stage', '/issuance'],
});

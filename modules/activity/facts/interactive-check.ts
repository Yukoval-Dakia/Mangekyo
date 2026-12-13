import { defineFact } from '@mangekyo/kernel';
import { interactiveCheck, interactiveCheckType } from '../views/interactive-check.ts';

export default defineFact({
  type: interactiveCheckType, schema: { parse: interactiveCheck }, correctableFields: () => [],
});

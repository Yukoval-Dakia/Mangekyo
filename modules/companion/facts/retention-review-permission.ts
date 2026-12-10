import { defineFact } from '@mangekyo/kernel';
import { retentionReviewPermission, retentionReviewPermissionType } from '../views/research.ts';

export default defineFact({
  type: retentionReviewPermissionType,
  schema: { parse: retentionReviewPermission },
});

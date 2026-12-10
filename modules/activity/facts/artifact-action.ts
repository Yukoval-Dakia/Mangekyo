import { defineFact } from '@mangekyo/kernel';
import { artifactActionRecord } from '../views/artifact-action-values.ts';
export default defineFact({ type: 'activity.artifactAction', schema: { parse: artifactActionRecord } });

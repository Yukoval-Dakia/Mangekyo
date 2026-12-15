import { defineFact } from '@mangekyo/kernel';
import { parseActivity } from './offering/activity.ts';

export default defineFact({ type: 'companion.surfaceActivity', schema: { parse: parseActivity } });

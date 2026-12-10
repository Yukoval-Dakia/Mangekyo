import { defineFact } from '@mangekyo/kernel';
import { memoryHoldType, memoryHoldValue } from '../views/memory-keypoints.ts';

export default defineFact({ type: memoryHoldType, schema: { parse: memoryHoldValue } });

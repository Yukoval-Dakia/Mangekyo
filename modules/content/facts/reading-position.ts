import { defineFact } from '@mangekyo/kernel';
import { readingPosition, readingPositionType } from '../views/reading-position.ts';

export default defineFact({ type: readingPositionType, schema: { parse: readingPosition } });

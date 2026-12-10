import { defineFact } from '@mangekyo/kernel';
import { captureSourceType, sourceEnvelope } from '../views/source.ts';

export default defineFact({ type: captureSourceType, schema: { parse: sourceEnvelope } });

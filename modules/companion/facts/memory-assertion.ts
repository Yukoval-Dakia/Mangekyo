import { defineFact } from '@mangekyo/kernel';
import { memoryAssertion, memoryAssertionType } from '../views/memory-assertion.ts';

import { extractedUnderstanding, isExtractedUnderstanding } from '../views/understanding.ts';

export default defineFact({ type: memoryAssertionType, schema: { parse: (value: unknown) => isExtractedUnderstanding(value) ? extractedUnderstanding(value) : memoryAssertion(value) } });

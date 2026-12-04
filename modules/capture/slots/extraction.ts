import { defineSlot } from '@mangekyo/kernel';
import { extractionSlot, extractionWorkKey, parseExtractionKey } from '../extraction-pipeline.ts';

export default defineSlot({
  type: extractionSlot,
  key: input => extractionWorkKey(parseExtractionKey(input)),
  policy: 'lazy',
  triggers: [],
});

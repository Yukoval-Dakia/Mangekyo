import { defineSlot } from '@mangekyo/kernel';
import { extractionSlot, extractionWorkKey, parseExtractionKey } from '../views/extraction-pipeline.ts';

export default defineSlot({
  type: extractionSlot,
  key: input => extractionWorkKey(parseExtractionKey(input)),
  policy: 'lazy',
  triggers: [],
});

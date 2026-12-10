import { defineFact } from '@mangekyo/kernel';
import { vocabCue, vocabCueType } from '../views/vocab-cue-values.ts';

export default defineFact({
  type: vocabCueType,
  schema: { parse: vocabCue },
  correctableFields: () => ['/state', '/sentence'],
});

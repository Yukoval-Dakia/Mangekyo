import { defineFact } from '@mangekyo/kernel';
import { vocabCue, vocabCueType } from '../vocab-cue.ts';

export default defineFact({
  type: vocabCueType,
  schema: { parse: vocabCue },
  correctableFields: () => ['/state', '/sentence'],
});

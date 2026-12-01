import { defineFact } from '@mangekyo/kernel';
import { vocabDeckChunk, vocabDeckChunkType } from '../vocab-deck.ts';
export default defineFact({ type: vocabDeckChunkType, schema: { parse: vocabDeckChunk } });

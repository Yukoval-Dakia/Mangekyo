import { defineFact } from '@mangekyo/kernel';
import { vocabDeckChunk } from './vocab-deck/values.ts';
import { vocabDeckChunkType } from '../views/vocab-deck.ts';
export default defineFact({ type: vocabDeckChunkType, schema: { parse: vocabDeckChunk } });

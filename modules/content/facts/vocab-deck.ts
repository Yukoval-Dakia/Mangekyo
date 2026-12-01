import { defineFact } from '@mangekyo/kernel';
import { vocabDeck, vocabDeckType } from '../vocab-deck.ts';
export default defineFact({ type: vocabDeckType, schema: { parse: vocabDeck } });

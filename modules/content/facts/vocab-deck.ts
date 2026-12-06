import { defineFact } from '@mangekyo/kernel';
import { vocabDeck, vocabDeckType } from '../views/vocab-deck.ts';
export default defineFact({ type: vocabDeckType, schema: { parse: vocabDeck } });

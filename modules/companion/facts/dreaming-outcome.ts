import { defineFact } from '@mangekyo/kernel';
import { dreamingOutcomeState, dreamingOutcomeType } from '../views/dreaming-outcome.ts';

export default defineFact({ type: dreamingOutcomeType, schema: { parse: dreamingOutcomeState } });

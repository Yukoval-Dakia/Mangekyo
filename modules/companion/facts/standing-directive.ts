import { defineFact } from '@mangekyo/kernel';
import { standingDirective, standingDirectiveType } from '../standing-directive.ts';

export default defineFact({ type: standingDirectiveType, schema: { parse: standingDirective } });

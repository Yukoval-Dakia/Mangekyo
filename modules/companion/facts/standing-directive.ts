import { defineFact } from '@mangekyo/kernel';
import { standingDirective, standingDirectiveType } from '../views/standing-directive.ts';

export default defineFact({ type: standingDirectiveType, schema: { parse: standingDirective } });

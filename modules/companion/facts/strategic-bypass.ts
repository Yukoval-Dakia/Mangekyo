import { defineFact } from '@mangekyo/kernel';
import { bypassType, strategicBypass } from '../views/mistake-crystal-def.ts';

export default defineFact({ type: bypassType, schema: { parse: strategicBypass } });

import { defineFact } from '@mangekyo/kernel';
import { mistakeCrystal, mistakeCrystalType } from '../mistake-crystal-def.ts';

export default defineFact({ type: mistakeCrystalType, schema: { parse: mistakeCrystal } });

import { defineFact } from '@mangekyo/kernel';
import { mistakeCrystal, mistakeCrystalType } from '../views/mistake-crystal-def.ts';

export default defineFact({ type: mistakeCrystalType, schema: { parse: mistakeCrystal } });

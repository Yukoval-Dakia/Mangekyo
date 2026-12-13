import { defineFact } from '@mangekyo/kernel';
import { storedCrystal, mistakeCrystalType } from '../views/mistake-crystal-def.ts';

export default defineFact({ type: mistakeCrystalType, schema: { parse: storedCrystal } });

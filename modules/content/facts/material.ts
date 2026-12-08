import { defineFact } from '@mangekyo/kernel';
import { materialType, textMaterial } from '../views/text-material.ts';

export default defineFact({ type: materialType, schema: { parse: textMaterial } });

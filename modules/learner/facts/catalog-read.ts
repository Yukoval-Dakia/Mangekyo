import { defineFact } from '@mangekyo/kernel';
import { catalogRead, catalogReadType } from '../memorize-read.ts';

export default defineFact({ type: catalogReadType, schema: { parse: catalogRead } });

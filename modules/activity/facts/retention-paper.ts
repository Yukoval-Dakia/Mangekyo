import { defineFact } from '@mangekyo/kernel';
import { retentionPaper, retentionPaperType } from '../views/retention-posttest.ts';

export default defineFact({ type: retentionPaperType, schema: { parse: retentionPaper } });

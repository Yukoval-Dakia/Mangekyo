import { defineFact } from '@mangekyo/kernel';
import { alignmentDecisionType } from '../views/strategic-alignment.ts';
import { instant, strategicValue, text } from './common/fields.ts';

const parse = strategicValue(row => ({
  briefId: text(row.briefId), decision: text(row.decision), decidedAt: instant(row.decidedAt),
}));

export default defineFact({ type: alignmentDecisionType, schema: { parse } });

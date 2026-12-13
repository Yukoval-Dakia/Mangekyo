import { defineFact } from '@mangekyo/kernel';
import { paperIssuance, paperIssuanceType } from '../views/paper.ts';
import { storedPaperDefinition } from './paper/definitions.ts';

export default defineFact({ type: paperIssuanceType, schema: { parse: input => storedPaperDefinition(input, paperIssuance(input)) } });

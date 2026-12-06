import { defineFact } from '@mangekyo/kernel';
import { posttestIssuance, posttestIssuanceType } from '../views/retention-posttest.ts';

export default defineFact({ type: posttestIssuanceType, schema: { parse: posttestIssuance } });

import { defineCommand, factId, type FactId, type FactWrite } from '@mangekyo/kernel';
import { bounded, cognitiveRebuttal, rebuttalRecord } from '../facts/cognition/rebuttal.ts';
import {
  cognitiveRebuttalStoragePurpose, cognitiveRebuttalType, declareCognitiveRebuttalCommand, type CognitiveRebuttal,
} from '../views/cognitive-rebuttal-values.ts';

function cognitiveRebuttalDeclareInput(value: unknown): {
  readonly id: FactId; readonly data: CognitiveRebuttal; readonly teach: boolean; readonly research: boolean;
} {
  const input = rebuttalRecord(value);
  const teach = input.teach === true;
  const research = input.research === undefined ? teach : input.research === true;
  return { id: factId(bounded(input.id, 'id', 64)), data: cognitiveRebuttal(input.data), teach, research };
}

export default defineCommand({
  type: declareCognitiveRebuttalCommand,
  destructive: false,
  schema: { parse: cognitiveRebuttalDeclareInput },
  write: (_ctx, { id, data, teach, research }): readonly FactWrite[] => [
    {
      kind: 'create',
      id,
      factType: cognitiveRebuttalType,
      data,
      sticky: true,
      purpose: [
        cognitiveRebuttalStoragePurpose,
        ...(teach ? ['teaching'] : []),
        ...(research ? ['background-research'] : []),
      ],
    },
  ],
});

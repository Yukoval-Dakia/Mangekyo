import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import {
  cognitiveRebuttalDeclareInput,
  cognitiveRebuttalStoragePurpose,
  cognitiveRebuttalType,
  declareCognitiveRebuttalCommand,
} from '../views/cognitive-rebuttal-values.ts';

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

import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import {
  declarePreferenceCommand,
  learnerPreferenceType,
  storagePurpose,
} from '../views/understanding.ts';
import { preferenceDeclareInput } from './preference/input.ts';

export default defineCommand({
  type: declarePreferenceCommand,
  destructive: true,
  schema: { parse: preferenceDeclareInput },
  write: (_ctx, { id, data, teach, research }): readonly FactWrite[] => [
    {
      kind: 'create',
      id,
      factType: learnerPreferenceType,
      data,
      purpose: [
        storagePurpose,
        ...(teach ? ['teaching'] : []),
        ...(research ? ['background-research'] : []),
      ],
    },
  ],
});

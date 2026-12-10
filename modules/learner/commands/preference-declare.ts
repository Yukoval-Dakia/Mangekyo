import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import {
  declarePreferenceCommand,
  learnerPreferenceType,
  preferenceDeclareInput,
  storagePurpose,
} from '../views/preference-values.ts';

export default defineCommand({
  type: declarePreferenceCommand,
  destructive: true,
  schema: { parse(value: unknown) {
    const input = preferenceDeclareInput(value);
    const teach = (value as { teach?: unknown }).teach === true;
    const rawResearch = (value as { research?: unknown }).research;
    const research = rawResearch === undefined ? teach : rawResearch === true;
    return { ...input, teach, research };
  } },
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

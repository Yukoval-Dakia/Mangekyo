import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import {
  declarePreferenceCommand,
  learnerPreferenceType,
  preferenceDeclareInput,
  storagePurpose,
} from '../preference-values.ts';

export default defineCommand({
  type: declarePreferenceCommand,
  destructive: true,
  schema: { parse(value: unknown) {
    const input = preferenceDeclareInput(value);
    return { ...input, teach: (value as { teach?: unknown }).teach === true };
  } },
  write: (_ctx, { id, data, teach }): readonly FactWrite[] => [
    { kind: 'create', id, factType: learnerPreferenceType, data, purpose: teach ? [storagePurpose, 'teaching'] : [storagePurpose] },
  ],
});

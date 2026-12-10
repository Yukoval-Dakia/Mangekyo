import { defineDeriver, type EffectReceipt } from '@mangekyo/kernel';
import { extractionDeriver, extractionSlot, gatherExtraction, settleExtraction } from '../views/extraction-pipeline.ts';

type Input = Awaited<ReturnType<typeof gatherExtraction>>['data'] & { readonly receipts?: readonly EffectReceipt[] };

export default defineDeriver({
  name: extractionDeriver,
  version: '1',
  slot: extractionSlot,
  gather: gatherExtraction,
  derive: (input: Input) => settleExtraction(input, input.receipts ?? []),
});

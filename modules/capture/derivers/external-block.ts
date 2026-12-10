import { defineDeriver, type EffectReceipt } from '@mangekyo/kernel';
import { externalBlockDeriver, externalBlockSlot, gatherExternalBlock, settleExternalBlock } from '../views/external-block-work.ts';

type Input = Awaited<ReturnType<typeof gatherExternalBlock>>['data'] & { readonly receipts?: readonly EffectReceipt[] };

export default defineDeriver({
  name: externalBlockDeriver,
  version: '1',
  slot: externalBlockSlot,
  gather: gatherExternalBlock,
  derive: (input: Input) => settleExternalBlock(input, input.receipts ?? []),
});

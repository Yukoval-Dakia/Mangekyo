import { defineSlot } from '@mangekyo/kernel';
import { externalBlockSlot, externalBlockWorkKey } from '../views/external-block-work.ts';
import { externalBlockWitness } from '../views/external-blocks.ts';

export default defineSlot({
  type: externalBlockSlot,
  key: input => externalBlockWorkKey(externalBlockWitness(input)),
  policy: 'lazy',
  triggers: [],
});

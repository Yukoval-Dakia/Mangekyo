import { defineSlot } from '@mangekyo/kernel';
import { externalBlockSlot, externalBlockWorkKey } from '../views/external-block-work.ts';

export default defineSlot({
  type: externalBlockSlot,
  key: externalBlockWorkKey,
  policy: 'lazy',
  triggers: [],
});

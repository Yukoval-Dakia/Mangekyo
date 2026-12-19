import type { CommandHooks } from '@mangekyo/kernel';
import { clearHeldUtilization, createPropagationHooks, type SlotPropagationPolicy } from '@mangekyo/kernel/host-api';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { listMemoryHolds } from './memory-holds.ts';
import { carryRubricAssessments } from './workbook-assessment-read.ts';

export function createStudioCommandHooks({
  policies = [],
  afterFactsChanged,
}: {
  readonly policies?: readonly SlotPropagationPolicy[];
  readonly afterFactsChanged?: CommandHooks['onFactsChanged'];
} = {}): ReturnType<typeof createPropagationHooks> {
  const propagation = createPropagationHooks(policies);
  return {
    ...propagation,
    async onFactsChanged(tx, tick, changes) {
      if (changes.some(c => c.factType === memoryHoldType)) {
        await clearHeldUtilization(tx, [...await listMemoryHolds(tx)]);
      }
      await propagation.onFactsChanged(tx, tick, changes);
      await carryRubricAssessments(tx, tick, changes);
      await afterFactsChanged?.(tx, tick, changes);
    },
  };
}

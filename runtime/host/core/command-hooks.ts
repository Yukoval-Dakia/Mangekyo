import type { CommandHooks } from '@mangekyo/kernel';
import { createPropagationHooks, type SlotPropagationPolicy } from '@mangekyo/kernel/host-api';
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
      await propagation.onFactsChanged(tx, tick, changes);
      await carryRubricAssessments(tx, tick, changes);
      await afterFactsChanged?.(tx, tick, changes);
    },
  };
}

import { defineCommand, KernelCommandError, type FactWrite, type Revision } from '@mangekyo/kernel';
import { campaignArcType } from '../views/campaign-arc.ts';
import { subjectPostureType } from '../views/capacity-ledger.ts';
import { alignmentDecisionType } from '../views/strategic-alignment.ts';
import { triagePolicyType } from '../views/triage-policy.ts';
import { object } from '../facts/common/fields.ts';
import { target } from './common/target.ts';

export default defineCommand({
  type: 'plan.undoStrategicAlignment',
  destructive: true,
  requiredPurpose: 'storage',
  schema: { parse: (value: unknown) => target(object(value)) },
  async write(ctx, { id, expectedRev }): Promise<FactWrite[]> {
    const current = await ctx.read.fact(id, { mode: 'following' });
    if (current.ref.rev !== expectedRev) {
      throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${id}`);
    }
    if (![campaignArcType, triagePolicyType, subjectPostureType, alignmentDecisionType].includes(current.type))
      throw new Error('这不是战略安排。');
    const previous = expectedRev === 1 ? undefined
      : await ctx.read.fact(id, { mode: 'pinned', rev: (expectedRev - 1) as Revision });
    // An empty first revision restores the unset state and allows a later edit under the same ID.
    return [{ kind: 'correct', id, expectedRev, data: previous?.value ?? {} }];
  },
});

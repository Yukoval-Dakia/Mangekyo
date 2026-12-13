import { defineCommand, factId, isFactNotFound, stableId, type FactWrite } from '@mangekyo/kernel';
import { ClaimInputError } from '../views/claim.ts';
import memoryHold from '../facts/memory-hold.ts';
import { setMemoryHoldCommand } from '../views/memory-keypoints.ts';

const holdableTypes = new Set([
  'companion.claim', 'companion.memoryAssertion', 'companion.mistakeCrystal', 'learner.misconception', 'learner.preference', 'learner.playbook',
  'activity.studyTurn', 'activity.workbookAttempt',
]);

export default defineCommand({
  type: setMemoryHoldCommand,
  destructive: true,
  schema: memoryHold.schema,
  async write(ctx, hold): Promise<readonly FactWrite[]> {
    const id = factId(stableId('memory-hold', hold.target));
    const target = await ctx.read.fact(hold.target, { mode: 'following' });
    if (!holdableTypes.has(target.type))
      throw new ClaimInputError('这条记录不支持暂不带入。');
    const current = await ctx.read.fact(id, { mode: 'following' }).catch(error => {
      if (!isFactNotFound(error)) throw error;
      return undefined;
    });
    if (!current) return hold.held ? [{ kind: 'create', id, factType: memoryHold.type, purpose: ['storage'], data: hold }] : [];
    if (current.type !== memoryHold.type) throw new ClaimInputError('暂不带入标记不可用。');
    const prior = memoryHold.schema.parse(current.value);
    if (prior.target !== hold.target) throw new ClaimInputError('暂不带入标记的目标不可变更。');
    if (prior.held === hold.held) return [];
    return [{ kind: 'correct', id, expectedRev: current.ref.rev, data: hold }];
  },
});

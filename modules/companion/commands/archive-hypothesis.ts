import { defineCommand } from '@mangekyo/kernel';
import { archiveHypothesisCommand, inactiveHypothesis } from '../views/belief.ts';
import { claimRef, ClaimInputError } from '../views/claim.ts';

export default defineCommand({
  type: archiveHypothesisCommand,
  destructive: false,
  requiredPurpose: 'storage',
  schema: { parse: claimRef },
  async write(ctx, ref) {
    const current = await ctx.read.fact(ref.id, { mode: 'following' });
    const data = await inactiveHypothesis(ctx.read, current, Date.now());
    if (!data || current.ref.rev !== ref.rev || current.accessEpoch !== ref.accessEpoch)
      throw new ClaimInputError('这条假设已变化。');
    // 保留完整的前版和用途，沿用信念读取的非活动标志，不产生本人声明。
    return [{
      kind: 'revise', id: ref.id, expectedRev: ref.rev,
      data: { ...data, cognitive_state: 'resolved', belief: { ...data.belief, forgotten: true } },
    }];
  },
});

import { defineCommand, KernelCommandError, type FactWrite } from '@mangekyo/kernel';
import { knowledgeEdgeType, withdrawKnowledgeEdgeCommand } from '../views/knowledge-edge.ts';
import { compact, contentInvalid, fields, opt, pageId, record, revision, text, tick } from '../views/parse.ts';

export default defineCommand({
  type: withdrawKnowledgeEdgeCommand,
  destructive: true,
  schema: {
    parse(input: unknown) {
      const value = record(input);
      fields(value, 'id', 'expectedRev', 'expectedAccessEpoch', 'reason');
      return {
        id: pageId(value.id),
        expectedRev: revision(value.expectedRev),
        ...compact({
          expectedAccessEpoch: opt(value.expectedAccessEpoch, tick),
          reason: opt(value.reason, raw => {
            const cleaned = text(raw, '撤回理由').trim();
            if (cleaned.length > 500) throw contentInvalid('撤回理由过长。');
            return cleaned;
          }),
        }),
      };
    },
  },
  async write(ctx, { id, expectedRev, expectedAccessEpoch }): Promise<readonly FactWrite[]> {
    const current = await ctx.read.fact(id, { mode: 'following' });
    if (
      current.ref.rev !== expectedRev ||
      current.type !== knowledgeEdgeType ||
      (expectedAccessEpoch !== undefined && current.accessEpoch !== expectedAccessEpoch)
    ) {
      throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${id}`);
    }
    return [{ kind: 'retract', id, expectedRev }];
  },
});

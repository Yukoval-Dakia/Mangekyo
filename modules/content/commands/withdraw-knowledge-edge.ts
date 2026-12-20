import { defineCommand, KernelCommandError, type FactWrite } from '@mangekyo/kernel';
import { knowledgeEdgeType, withdrawKnowledgeEdgeCommand } from '../views/knowledge-edge.ts';
import { fields, pageId, record, revision } from '../views/parse.ts';

export default defineCommand({
  type: withdrawKnowledgeEdgeCommand,
  destructive: true,
  schema: { parse(input: unknown) {
    const value = record(input);
    fields(value, 'id', 'expectedRev');
    return {id:pageId(value.id), expectedRev:revision(value.expectedRev)};
  } },
  async write(ctx, {id, expectedRev}): Promise<readonly FactWrite[]> {
    const current = await ctx.read.fact(id, {mode:'following'});
    if (current.ref.rev !== expectedRev || current.type !== knowledgeEdgeType) {
      throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${id}`);
    }
    return [{kind:'retract', id, expectedRev}];
  },
});

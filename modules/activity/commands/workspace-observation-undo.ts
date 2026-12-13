import { defineCommand, factId, type FactWrite } from '@mangekyo/kernel';
import { optionalRecord } from '../views/validation.ts';
import entryFact from '../facts/workspace-entry.ts';
import { WorkspaceInputError } from '../views/workspace-entry-values.ts';

export default defineCommand({
  type: 'activity.withdrawWorkspaceObservation', destructive: true,
  schema: {
    parse(input: unknown) {
      const row = optionalRecord(input);
      if (!row || typeof row.id !== 'string') throw new WorkspaceInputError('观察引用无效。');
      return { id: factId(row.id) };
    },
  },
  async write(ctx, { id }): Promise<readonly FactWrite[]> {
    const current = await ctx.read.fact(id, { mode: 'following' });
    if (current.ref.rev !== 1 || current.type !== entryFact.type || entryFact.schema.parse(current.value).kind !== 'observation') {
      throw new WorkspaceInputError('观察已编辑，不能撤回原始版本。');
    }
    return [{ kind: 'retract', id, expectedRev: current.ref.rev }];
  },
});

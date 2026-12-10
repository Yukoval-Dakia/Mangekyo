import { defineCommand, factId, isFactNotFound, type FactWrite } from '@mangekyo/kernel';
import {
  blackboardEntry, blackboardEntryType, parseBlackboardRecordInput, recordBlackboardCommand, serializeBlackboardEntry,
} from '../views/research-blackboard.ts';
import { researchPurpose } from '../views/research.ts';

class BlackboardInputError extends Error {}

export default defineCommand({
  type: recordBlackboardCommand,
  destructive: false,
  schema: { parse: parseBlackboardRecordInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    if (input.action === 'append') {
      try {
        await ctx.read.fact(factId(input.id), { mode: 'following' });
        throw new BlackboardInputError('同标识白板条目已存在。');
      } catch (error) {
        if (!isFactNotFound(error)) throw error;
      }
      return [{
        kind: 'create',
        id: factId(input.id),
        factType: blackboardEntryType,
        purpose: ['storage', researchPurpose],
        data: serializeBlackboardEntry(input.entry),
      }];
    }
    const fact = await ctx.read.fact(factId(input.id), { mode: 'following' });
    if (fact.type !== blackboardEntryType) throw new BlackboardInputError('对象不是白板条目。');
    if (fact.ref.rev !== input.expectedRev) throw new BlackboardInputError('白板条目版本已变更。');
    const prior = blackboardEntry(fact.value);
    if (prior.ownerRunId !== input.entry.ownerRunId) throw new BlackboardInputError('白板条目只能由归属运行修订。');
    return [{ kind: 'revise', id: factId(input.id), expectedRev: input.expectedRev, data: serializeBlackboardEntry(input.entry) }];
  },
});

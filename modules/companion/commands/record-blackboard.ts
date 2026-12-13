import { defineCommand, factId, type FactWrite } from '@mangekyo/kernel';
import { readForCreation } from './research/current-fact.ts';
import { isNonEmptyStr, optionalRev, requireObj, toJson } from '../facts/shared/values.ts';
import { blackboardEntry, blackboardEntryType, recordBlackboardCommand } from '../views/research-blackboard.ts';
import { researchPurpose } from '../views/research.ts';

function parseBlackboardRecordInput(value: unknown) {
  const raw = requireObj(value, '白板写入格式无效。');
  const id = isNonEmptyStr(raw.id) ? raw.id.trim() : '';
  if (!id) throw new Error('白板写入缺少稳定标识。');
  const entry = blackboardEntry(raw.entry);
  if (raw.action === 'append') return { action: 'append', id, entry } as const;
  if (raw.action === 'amend') {
    const expectedRev = optionalRev(raw.expectedRev);
    if (expectedRev === undefined) throw new Error('白板修订缺少版本。');
    return { action: 'amend', id, expectedRev, entry } as const;
  }
  throw new Error('未知的白板写入操作。');
}

class BlackboardInputError extends Error {}

export default defineCommand({
  type: recordBlackboardCommand,
  destructive: false,
  schema: { parse: parseBlackboardRecordInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const id = factId(input.id);
    if (input.action === 'append') {
      if (await readForCreation(ctx.read, id)) throw new BlackboardInputError('同标识白板条目已存在。');
      return [{
        kind: 'create',
        id,
        factType: blackboardEntryType,
        purpose: ['storage', researchPurpose],
        data: toJson(input.entry),
      }];
    }
    const fact = await ctx.read.fact(id, { mode: 'following' });
    if (fact.type !== blackboardEntryType) throw new BlackboardInputError('对象不是白板条目。');
    if (fact.ref.rev !== input.expectedRev) throw new BlackboardInputError('白板条目版本已变更。');
    const prior = blackboardEntry(fact.value);
    if (prior.ownerRunId !== input.entry.ownerRunId) throw new BlackboardInputError('白板条目只能由归属运行修订。');
    return [{ kind: 'revise', id, expectedRev: input.expectedRev, data: toJson(input.entry) }];
  },
});

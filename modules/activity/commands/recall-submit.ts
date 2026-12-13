import { defineCommand } from '@mangekyo/kernel';
import issuanceFact from '../facts/recall-issuance.ts';
import submissionFact from '../facts/recall-submission.ts';
import { storagePurpose } from '../views/library-values.ts';
import { submitRecallCommand } from '../views/recall-values.ts';
import { creation } from '../views/study-values.ts';

export default defineCommand({
  type: submitRecallCommand, destructive: false, schema: creation(submissionFact.schema.parse),
  write: async (ctx, { id, data }) => {
    const issuance = await ctx.read.fact(data.issuance.id, { mode: 'pinned', rev: data.issuance.rev });
    if (issuance.type !== issuanceFact.type || !issuanceFact.schema.parse(issuance.value).items.some(item => item.itemId === data.itemId)) {
      throw new Error('回忆题作答与发放题项不匹配。');
    }
    return [{ kind: 'create', id, factType: submissionFact.type, data, purpose: [storagePurpose] }];
  },
});

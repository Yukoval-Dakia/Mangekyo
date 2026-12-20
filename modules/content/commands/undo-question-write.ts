import { defineCommand, KernelCommandError } from '@mangekyo/kernel';
import { assetType, questionAsset } from '../views/asset-contract.ts';
import { readQuestionState } from '../views/question-state.ts';
import { parseQuestionUndo } from './question/input.ts';
import { writeQuestionRevision } from './question/writes.ts';

export default defineCommand({
  type: 'content.undoQuestionWrite',
  destructive: true,
  schema: { parse: parseQuestionUndo },
  async write(ctx, { id, expectedRev, priorRev }) {
    const current = await ctx.read.fact(id, { mode: 'following' });
    if (current.ref.rev !== expectedRev) {
      throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${id}`);
    }
    if (current.type !== assetType) throw new Error('请选择题目资产。');
    questionAsset(current.value);
    if (expectedRev === 1 && priorRev === null) {
      const { snapshot, state } = await readQuestionState(ctx.read, id);
      const last = { action: 'withdraw', scope: 'all', reason: '学习者撤回题目。' } as const;
      return [{
        kind: 'correct', id: snapshot.ref.id, expectedRev: snapshot.ref.rev,
        data: { ...state, last, restrictions: [last, ...state.restrictions.filter(entry => entry.scope !== 'all')] },
      }];
    }
    if (priorRev !== expectedRev - 1) throw new Error('撤回凭据与题版不符。');
    const asset = questionAsset((await ctx.read.fact(id, { mode: 'pinned', rev: priorRev })).value);
    return writeQuestionRevision(ctx, { kind: 'correct', id, expectedRev, data: asset }, current.purpose);
  },
});

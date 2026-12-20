import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { classroomType } from '../views/classroom-values.ts';
import { storagePurpose } from '../views/library-values.ts';
import {
  issueTargetedActionCommand, issueTargetedActionInput, targetedAction, targetedActionType,
} from '../views/targeted-action-values.ts';
import { workbookAttemptType, workbookPaperType } from '../views/workbook-values.ts';

export default defineCommand({
  type: issueTargetedActionCommand,
  destructive: true,
  requiredPurpose: storagePurpose,
  schema: { parse: issueTargetedActionInput },
  async write(ctx, { id, expectedRev, issuance }): Promise<readonly FactWrite[]> {
    const currentFact = await ctx.read.fact(id, { mode: 'following' });
    if (currentFact.type !== targetedActionType || currentFact.ref.rev !== expectedRev) {
      throw new Error('靶向候选版本已变化，请刷新后重试。');
    }
    const current = targetedAction(currentFact.value);
    if (current.stage !== 'candidate' || current.issuance !== null) {
      throw new Error('该靶向候选已发放或不可再次发放。');
    }
    const paperFact = await ctx.read.fact(current.anchor.paperId, { mode: 'following' });
    if (
      paperFact.type !== workbookPaperType ||
      paperFact.ref.rev !== current.anchor.paperRev ||
      paperFact.accessEpoch !== current.anchor.paperAccessEpoch
    ) {
      throw new Error('原卷版本已漂移，请重新准备靶向候选。');
    }
    const attemptFact = await ctx.read.fact(current.anchor.attemptId, { mode: 'following' });
    if (
      attemptFact.type !== workbookAttemptType ||
      attemptFact.ref.rev !== current.anchor.attemptRev ||
      attemptFact.accessEpoch !== current.anchor.attemptAccessEpoch
    ) {
      throw new Error('原答版本已漂移，请重新准备靶向候选。');
    }
    if (issuance.kind === 'paper') {
      if (current.kind === 'targeted_classroom') throw new Error('靶向课堂不能绑定试卷发放。');
      const issued = await ctx.read.fact(issuance.paperId, { mode: 'following' });
      if (issued.type !== workbookPaperType || issued.ref.rev !== issuance.paperRev) {
        throw new Error('实际发放的练习卷不存在或版本不匹配。');
      }
    } else {
      if (current.kind !== 'targeted_classroom') throw new Error('微卷或变式不能绑定课堂发放。');
      const issued = await ctx.read.fact(issuance.classroomId, { mode: 'following' });
      if (issued.type !== classroomType || issued.ref.rev !== issuance.classroomRev) {
        throw new Error('实际发放的靶向课堂不存在或版本不匹配。');
      }
    }
    return [{
      kind: 'correct',
      id,
      expectedRev,
      data: { ...current, stage: 'issued', issuance },
    }];
  },
});

import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { resolveWorkbookAppeal, reviewObject, reviewRevision, workbookGradeAppeal, workbookGradeAppealType,
  workbookReviewId, workbookReviewTarget, workbookReviewWitness } from '../workbook-review-values.ts';

export default defineCommand({
  type: resolveWorkbookAppeal,
  schema: { parse: value => ({ ...workbookReviewTarget(value), expectedRev: reviewRevision(reviewObject(value).expectedRev) }) },
  requiredPurpose: 'storage',
  destructive: true,
  async write({ read }, input): Promise<FactWrite[]> {
    const { attemptRef, resolution } = workbookReviewWitness(read, input);
    if (!resolution || resolution.verdict === 'pending') throw new Error('需要完成的独立复核结论。');
    const id = workbookReviewId(workbookGradeAppealType, input);
    const current = await read.fact(id, { mode: 'following' });
    const appeal = workbookGradeAppeal(current.value);
    if (current.type !== workbookGradeAppealType || current.ref.rev !== input.expectedRev ||
        appeal.status !== 'pending' || appeal.attemptRef.rev !== attemptRef.rev) throw new Error('申诉版本已变化。');
    const { paperId, attemptId, itemId, history, ...pending } = appeal;
    const settled = { ...pending, status: 'resolved' as const, resolution };
    return [{ kind: 'correct', id, expectedRev: input.expectedRev,
      data: { paperId, attemptId, itemId, ...settled, history: [...history, settled] } }];
  },
});

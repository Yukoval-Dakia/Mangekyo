import { defineCommand, isFactNotFound, type FactWrite } from '@mangekyo/kernel';
import { workbookAppealGradeId, workbookAppealGradePurposes, workbookAppealGradeType } from '../views/workbook-appeal-grade.ts';
import { reviewObject, reviewRevision } from '../facts/workbook/fields.ts';
import { resolveWorkbookAppeal, workbookGradeAppealType,
  workbookReviewId, workbookReviewTarget, workbookReviewWitness } from '../views/workbook-review-values.ts';
import { workbookGradeAppeal } from '../facts/workbook/appeal.ts';

export default defineCommand({
  type: resolveWorkbookAppeal,
  schema: { parse: value => ({ ...workbookReviewTarget(value), expectedRev: reviewRevision(reviewObject(value).expectedRev) }) },
  requiredPurpose: 'storage',
  destructive: true,
  async write({ read }, input): Promise<FactWrite[]> {
    const { attemptRef, resolution, assessmentBasis } = workbookReviewWitness(read, input);
    if (!assessmentBasis || !resolution || resolution.verdict === 'pending') throw new Error('需要完成的独立复核结论。');
    const id = workbookReviewId(workbookGradeAppealType, input);
    const current = await read.fact(id, { mode: 'following' });
    const appeal = workbookGradeAppeal(current.value);
    if (current.type !== workbookGradeAppealType || current.ref.rev !== input.expectedRev ||
        appeal.status !== 'pending' || appeal.attemptRef.rev !== attemptRef.rev) throw new Error('申诉版本已变化。');
    const { paperId, attemptId, itemId, history, ...pending } = appeal;
    const settled = { ...pending, status: 'resolved' as const, resolution };
    const target = { paperId, attemptId, itemId };
    const { verdict, score, resolvedAt } = resolution;
    const gradeId = workbookAppealGradeId(target, attemptRef.rev);
    const previous = await read.fact(gradeId, { mode: 'following' }).catch(error => {
      if (isFactNotFound(error)) return undefined;
      throw error;
    });
    if (previous && previous.type !== workbookAppealGradeType) throw new Error('复核判分记录类型不符。');
    const data = { ...target, attemptRev: attemptRef.rev, verdict, ...(score ? { score } : {}), resolvedAt, basis: assessmentBasis };
    return [
      { kind: 'correct', id, expectedRev: input.expectedRev, data: { ...target, ...settled, history: [...history, settled] } },
      previous ? { kind: 'correct', id: gradeId, expectedRev: previous.ref.rev, data }
        : { kind: 'create', id: gradeId, factType: workbookAppealGradeType, purpose: workbookAppealGradePurposes(assessmentBasis), data },
    ];
  },
});

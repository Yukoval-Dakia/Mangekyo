import { defineCommand, isFactNotFound, type FactWrite } from '@mangekyo/kernel';
import { readWorkbookAppealGrade } from '../views/workbook-appeal-grade.ts';
import { reviewObject, text } from '../facts/workbook/fields.ts';
import { submitWorkbookAppeal, workbookGradeAppealType, workbookReviewId, workbookReviewTarget, workbookReviewWitness } from '../views/workbook-review-values.ts';
import { workbookGradeAppeal } from '../facts/workbook/appeal.ts';

export default defineCommand({
  type: submitWorkbookAppeal,
  schema: {
    parse(value) {
      const row = reviewObject(value);
      return { ...workbookReviewTarget(row), reason: text(row.reason, '申诉理由', 2000) };
    },
  },
  requiredPurpose: 'storage',
  destructive: true,
  async write({ read }, input): Promise<FactWrite[]> {
    const { attemptRef, now, prior } = workbookReviewWitness(read, input);
    if (!prior) throw new Error('需要留档的原判。');
    const id = workbookReviewId(workbookGradeAppealType, input);
    const data = { ...input, attemptRef, priorAssessmentSnapshot: prior, submittedAt: now, status: 'pending' as const };
    const current = await read.fact(id, { mode: 'following' }).catch(error => {
      if (isFactNotFound(error)) return null;
      throw error;
    });
    if (!current) return [{ kind: 'create', id, factType: workbookGradeAppealType, data: { ...data, history: [] }, purpose: ['storage'] }];
    if (current.type !== workbookGradeAppealType) throw new Error('申诉记录类型不符。');
    const { paperId, attemptId, itemId, history, ...previous } = workbookGradeAppeal(current.value);
    if (previous.attemptRef.rev === attemptRef.rev &&
        (previous.status === 'pending' || await readWorkbookAppealGrade(read, paperId, attemptRef, itemId))) return [];
    return [{ kind: 'correct', id, expectedRev: current.ref.rev, data: { ...data, history: previous.status === 'pending' ? [...history, previous] : history } }];
  },
});

import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { workbookAppealGrade } from '../facts/workbook/appeal.ts';
import { alignWorkbookAppealGradePurpose, workbookAppealGradeId, workbookAppealGradePurposes, workbookAppealGradeType } from '../views/workbook-appeal-grade.ts';
import { workbookReviewTarget, workbookReviewWitness } from '../views/workbook-review-values.ts';

export default defineCommand({
  type: alignWorkbookAppealGradePurpose,
  schema: { parse: workbookReviewTarget },
  requiredPurpose: 'storage',
  destructive: true,
  async write({ read }, target): Promise<FactWrite[]> {
    const { attemptRef, resolution } = workbookReviewWitness(read, target);
    const id = workbookAppealGradeId(target, attemptRef.rev);
    const grade = await read.fact(id, { mode: 'following' });
    const data = workbookAppealGrade(grade.value);
    if (grade.type !== workbookAppealGradeType || !resolution || data.resolvedAt !== resolution.resolvedAt)
      throw new Error('需要本次复核判分。');
    const purpose = workbookAppealGradePurposes(data.basis);
    if (purpose.length === grade.purpose.length && purpose.every(use => grade.purpose.includes(use))) return [];
    return [{ kind: 'set_purpose', id, expectedRev: grade.ref.rev, purpose }];
  },
});

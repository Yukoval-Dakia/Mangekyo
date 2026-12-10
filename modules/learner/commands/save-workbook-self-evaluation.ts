import { defineCommand, isFactNotFound, type FactWrite } from '@mangekyo/kernel';
import { saveWorkbookSelfEvaluation, selfEvaluationInput, workbookReviewId, workbookReviewWitness, workbookSelfEvaluationType } from '../views/workbook-review-values.ts';

export default defineCommand({
  type: saveWorkbookSelfEvaluation,
  schema: { parse: selfEvaluationInput },
  requiredPurpose: 'storage',
  destructive: true,
  async write({ read }, input): Promise<FactWrite[]> {
    const { attemptRef, now } = workbookReviewWitness(read, input);
    const id = workbookReviewId(workbookSelfEvaluationType, input);
    const data = { ...input, attemptRef, recordedAt: now };
    const current = await read.fact(id, { mode: 'following' }).catch(error => {
      if (isFactNotFound(error)) return null;
      throw error;
    });
    if (!current) return [{ kind: 'create', id, factType: workbookSelfEvaluationType, data, purpose: ['storage'], sticky: true }];
    if (current.type !== workbookSelfEvaluationType) throw new Error('自评记录类型不符。');
    return [{ kind: 'correct', id, expectedRev: current.ref.rev, data }];
  },
});

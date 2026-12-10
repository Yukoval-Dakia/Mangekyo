import { defineCommand } from '@mangekyo/kernel';
import { intakeDocument, intakeFactType } from '../views/intake-document.ts';
import { capturedPaperProcessRun } from '../views/paper-process-intake.ts';
import { checkPaperReview, intakePaperReviewInput, recordIntakePaperReview } from '../views/paper-process-review.ts';

export default defineCommand({
  type: recordIntakePaperReview,
  destructive: true,
  schema: { parse: intakePaperReviewInput },
  async write(ctx, input) {
    const fact = await ctx.read.fact(input.intakeId, { mode: 'following' });
    if (fact.type !== intakeFactType || fact.ref.rev !== input.revision) throw new Error('纸卷作答已有更新。');
    const document = intakeDocument(fact.value);
    const view = capturedPaperProcessRun(document, fact);
    if (!view.pages.length || document.extraction.status === 'pending') throw new Error('纸卷正在识别或尚无可用结果。');
    checkPaperReview(view, input.review);
    return [{ kind: 'correct', id: fact.ref.id, expectedRev: fact.ref.rev, data: { ...document, paperReview: input.review } }];
  },
});

import { defineCommand } from '@mangekyo/kernel';
import { readPaperProcessRun } from '../views/paper-answers.ts';
import { checkPaperReview, paperProcessReviewInput, paperRunReview, recordPaperProcessReview } from '../views/paper-process-review.ts';
import { paperRun, paperRunType } from '../views/paper.ts';
import { captureInt, captureObject } from '../views/parse.ts';

export default defineCommand({
  type: recordPaperProcessReview,
  destructive: true,
  schema: { parse(value: unknown) {
    const row = captureObject(value);
    return { ...paperProcessReviewInput(row), review: paperRunReview(row.review),
      revision: captureInt(row.revision, 1, Number.MAX_SAFE_INTEGER, '作答版本') };
  } },
  async write(ctx, { review, revision, ...request }) {
    const view = await readPaperProcessRun(ctx.read, request);
    const fact = await ctx.read.fact(view.runId, { mode: 'following' });
    if (fact.type !== paperRunType || fact.ref.rev !== revision) throw new Error('纸卷作答已有更新。');
    const run = paperRun(fact.value);
    checkPaperReview(view, review);
    return [{ kind: 'correct', id: view.runId, expectedRev: fact.ref.rev, data: { ...run, review } }];
  },
});

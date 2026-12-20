import { defineCommand, factId, KernelCommandError, type FactWrite } from '@mangekyo/kernel';
import { isPositiveRevision } from '../views/validation.ts';
import { setWorkbookResearchUse, workbookAttempt, workbookResearchPurpose } from '../views/workbook-values.ts';

export default defineCommand({
  type: setWorkbookResearchUse, destructive: true,
  schema: {
    parse(value: unknown) {
      const { paperId, attemptId, revision, allowed } = value as Record<string, unknown>;
      if (typeof allowed !== 'boolean' || !isPositiveRevision(revision)) throw new Error('原作用途或版本无效。');
      return { paperId: factId(String(paperId)), attemptId: factId(String(attemptId)), revision, allowed };
    },
  },
  async write(ctx, { paperId, attemptId, revision, allowed }): Promise<readonly FactWrite[]> {
    const attempt = await ctx.read.fact(attemptId, { mode: 'following' });
    if (workbookAttempt(attempt.value).paperId !== paperId) throw new Error('原作不属于这份试卷。');
    if (attempt.ref.rev !== revision) throw new KernelCommandError('revision_conflict', 'Fact revision conflict');
    if (attempt.purpose.includes(workbookResearchPurpose) === allowed) return [];
    const purposes = attempt.purpose.filter(p => p !== workbookResearchPurpose);
    if (allowed) purposes.push(workbookResearchPurpose);
    return [{ kind: 'set_purpose', id: attemptId, expectedRev: revision, purpose: purposes }];
  },
});

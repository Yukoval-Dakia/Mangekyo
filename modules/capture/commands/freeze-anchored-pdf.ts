import { defineCommand } from '@mangekyo/kernel';
import { cleanPdfBytes, cleanPdfInput, freezeAnchoredPdf } from '../views/anchored-pdf-archive.ts';
import { checkedPaperIssuance, openIssuedPaper } from '../views/paper.ts';

export default defineCommand({
  type: freezeAnchoredPdf,
  destructive: false,
  schema: { parse: cleanPdfInput },
  async write(ctx, { issuanceId, layoutHash, sha256 }) {
    const fact = await ctx.read.fact(issuanceId, { mode: 'following' });
    const issue = await checkedPaperIssuance(fact, issuanceId);
    const printed = await openIssuedPaper(ctx.read, issuanceId);
    if (printed.pageLayoutManifest?.layoutHash !== layoutHash) throw new Error('发行卷面已变化。');
    if (issue.cleanPdf) return [];
    const cleanPdf = await cleanPdfBytes(ctx.read, sha256);
    return [{ kind: 'correct', id: issuanceId, expectedRev: fact.ref.rev, data: { ...issue, cleanPdf } }];
  },
});

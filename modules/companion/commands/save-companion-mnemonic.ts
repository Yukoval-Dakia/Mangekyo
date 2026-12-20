import { defineCommand } from '@mangekyo/kernel';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { ownWordsClaim } from '@mangekyo/module-activity/views/takeaway-values';
import { studyTurn, studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import {
  sameWorkbookJson, workbookAttempt, workbookPaper, workbookPaperType,
} from '@mangekyo/module-activity/views/workbook-values';
import { assetType, parseAsset } from '@mangekyo/module-content/views/asset-contract';
import { claimType } from '../views/claim.ts';
import { saveTakeawayMnemonicCommand, saveTakeawayMnemonicInput } from '../views/takeaway-mnemonic.ts';

function sourceQuoteText(type: string, value: unknown): string | undefined {
  if (type === studyTurnType) {
    const turn = studyTurn(value);
    if (turn.turnOnly) return undefined;
    return typeof turn.answer === 'string' ? turn.answer : undefined;
  }
  if (type === 'activity.organizerNote' && value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    return typeof rec.markdown === 'string' ? rec.markdown : undefined;
  }
  return undefined;
}

export default defineCommand({
  type: saveTakeawayMnemonicCommand,
  destructive: false,
  requiredPurpose: storagePurpose,
  schema: { parse: saveTakeawayMnemonicInput },
  async write(ctx, { id, binding, concept, quoteSource }) {
    const quoteFact = await ctx.read.fact(quoteSource.id, { mode: 'following' });
    if (
      quoteFact.ref.rev !== quoteSource.rev ||
      quoteFact.accessEpoch !== quoteSource.accessEpoch
    ) {
      throw new Error('原话来源版本或授权已变化。');
    }
    const text = sourceQuoteText(quoteFact.type, quoteFact.value);
    if (!text || text.slice(quoteSource.start, quoteSource.end) !== binding.text) {
      throw new Error('助记必须逐字匹配学习者原话。');
    }
    const paperFact = await ctx.read.fact(binding.paperId, { mode: 'following' });
    if (paperFact.type !== workbookPaperType) throw new Error('助记只能绑定普通练习卷。');
    const attemptFact = await ctx.read.fact(binding.attempt.id, { mode: 'pinned', rev: binding.attempt.rev });
    if (attemptFact.type !== 'activity.workbookAttempt') throw new Error('助记必须绑定正式作答。');
    const attempt = workbookAttempt(attemptFact.value);
    const allowedResults = new Set(['incorrect', 'partial', 'pending', 'self-check']);
    if (
      attempt.paperId !== binding.paperId ||
      !sameWorkbookJson(attempt.paper, workbookPaper(paperFact.value)) ||
      !attempt.feedback.some(item => item.questionId === binding.itemId && allowedResults.has(item.result))
    ) {
      throw new Error('助记题位与实际作答不匹配。');
    }
    if (concept !== undefined) {
      const conceptFact = await ctx.read.fact(concept.id, { mode: 'following' });
      if (
        conceptFact.type !== assetType ||
        parseAsset(conceptFact.value).kind !== 'concept' ||
        conceptFact.ref.rev !== concept.rev ||
        conceptFact.accessEpoch !== concept.accessEpoch
      ) {
        throw new Error('助记概念锚点已变化。');
      }
    }
    return [{
      kind: 'create',
      id,
      factType: claimType,
      data: ownWordsClaim(binding, concept, attemptFact.accessEpoch),
      purpose: [storagePurpose],
    }];
  },
});

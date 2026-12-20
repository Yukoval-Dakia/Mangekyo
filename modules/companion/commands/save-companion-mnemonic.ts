import { defineCommand, type FactSnapshot } from '@mangekyo/kernel';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { ownWordsClaim } from '@mangekyo/module-activity/views/takeaway-values';
import { studyTurn, studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import { allowsPurpose } from '@mangekyo/module-activity/views/validation';
import {
  sameWorkbookJson, workbookAttempt, workbookPaper, workbookPaperType,
} from '@mangekyo/module-activity/views/workbook-values';
import { assetType, parseAsset } from '@mangekyo/module-content/views/asset-contract';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { claimType } from '../views/claim.ts';
import { saveTakeawayMnemonicCommand, saveTakeawayMnemonicInput } from '../views/takeaway-mnemonic.ts';

function assertTeachingUnisolated(fact: FactSnapshot, message: string): void {
  if (!allowsPurpose(fact.purpose, 'teaching') || isCuriosityIsolated(fact)) {
    throw new Error(message);
  }
}

function sourceQuoteText(fact: FactSnapshot): string | undefined {
  if (fact.purpose.some(p => p === 'turn-only' || p.startsWith('turn-only:'))) return undefined;
  if (fact.type === studyTurnType) {
    const turn = studyTurn(fact.value);
    if (turn.turnOnly) return undefined;
    return typeof turn.answer === 'string' ? turn.answer : undefined;
  }
  if (fact.type === 'activity.organizerNote' && fact.value && typeof fact.value === 'object') {
    const rec = fact.value as Record<string, unknown>;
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
    const quoteFact = await ctx.read.fact(quoteSource.id, { mode: 'following', requirePurpose: 'teaching' });
    if (
      quoteFact.ref.rev !== quoteSource.rev ||
      quoteFact.accessEpoch !== quoteSource.accessEpoch
    ) {
      throw new Error('原话来源版本或授权已变化。');
    }
    assertTeachingUnisolated(quoteFact, '原话来源未获教学授权或处于好奇隔离。');
    const text = sourceQuoteText(quoteFact);
    if (!text || text.slice(quoteSource.start, quoteSource.end) !== binding.text) {
      throw new Error('助记必须逐字匹配学习者原话。');
    }
    const paperFact = await ctx.read.fact(binding.paperId, { mode: 'following', requirePurpose: 'teaching' });
    if (paperFact.type !== workbookPaperType) throw new Error('助记只能绑定普通练习卷。');
    assertTeachingUnisolated(paperFact, '原卷未获教学授权或处于好奇隔离。');
    const attemptFact = await ctx.read.fact(binding.attempt.id, { mode: 'following', requirePurpose: 'teaching' });
    if (attemptFact.type !== 'activity.workbookAttempt' || attemptFact.ref.rev !== binding.attempt.rev) {
      throw new Error('助记必须绑定当前最新正式作答。');
    }
    assertTeachingUnisolated(attemptFact, '作答未获教学授权或处于好奇隔离。');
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
      const conceptFact = await ctx.read.fact(concept.id, { mode: 'following', requirePurpose: 'teaching' });
      if (
        conceptFact.type !== assetType ||
        parseAsset(conceptFact.value).kind !== 'concept' ||
        conceptFact.ref.rev !== concept.rev ||
        conceptFact.accessEpoch !== concept.accessEpoch
      ) {
        throw new Error('助记概念锚点已变化。');
      }
      assertTeachingUnisolated(conceptFact, '助记概念未获教学授权或处于好奇隔离。');
    }
    // L1 伴学助记保持可撤回非 sticky（省略 FactWrite.sticky 即内核 sticky=false），与 data.sticky=false 完全一致。
    return [{
      kind: 'create',
      id,
      factType: claimType,
      data: ownWordsClaim(binding, concept, attemptFact.accessEpoch, { sticky: false }),
      purpose: [storagePurpose],
    }];
  },
});

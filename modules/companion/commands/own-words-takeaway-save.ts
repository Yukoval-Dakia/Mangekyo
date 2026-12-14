import { claimType } from '../views/claim.ts';
import { defineCommand } from '@mangekyo/kernel';
import { assetType, parseAsset } from '@mangekyo/module-content/views/asset-contract';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { ownWordsClaim, saveOwnWordsTakeawayCommand, saveOwnWordsTakeawayInput } from '@mangekyo/module-activity/views/takeaway-values';
import {
  sameWorkbookJson, workbookAttempt, workbookPaper, workbookPaperType,
} from '@mangekyo/module-activity/views/workbook-values';

export default defineCommand({
  type: saveOwnWordsTakeawayCommand, destructive: false, schema: { parse: saveOwnWordsTakeawayInput },
  async write(ctx, { id, binding, concept }) {
    const paperFact = await ctx.read.fact(binding.paperId, { mode: 'following' });
    if (paperFact.type !== workbookPaperType) throw new Error('口诀只能绑定普通练习卷。');
    const attemptFact = await ctx.read.fact(binding.attempt.id, { mode: 'pinned', rev: binding.attempt.rev });
    if (attemptFact.type !== 'activity.workbookAttempt') throw new Error('口诀必须绑定正式作答。');
    const attempt = workbookAttempt(attemptFact.value);
    const allowedResults = new Set(['incorrect', 'partial', 'pending', 'self-check']);
    if (attempt.paperId !== binding.paperId || !sameWorkbookJson(attempt.paper, workbookPaper(paperFact.value)) ||
        !attempt.feedback.some(item => item.questionId === binding.itemId && allowedResults.has(item.result))) {
      throw new Error('口诀题位与实际作答不匹配。');
    }
    if (concept !== undefined) {
      const conceptFact = await ctx.read.fact(concept.id, { mode: 'following' });
      if (conceptFact.type !== assetType || parseAsset(conceptFact.value).kind !== 'concept' ||
          conceptFact.ref.rev !== concept.rev || conceptFact.accessEpoch !== concept.accessEpoch) {
        throw new Error('口诀概念锚点已变化。');
      }
    }
    return [{
      kind: 'create', id, factType: claimType, sticky: true,
      data: ownWordsClaim(binding, concept, attemptFact.accessEpoch), purpose: [storagePurpose],
    }];
  },
});

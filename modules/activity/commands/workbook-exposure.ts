import { defineCommand, factId, isFactNotFound, isFactUnavailable, stableId, type FactWrite } from '@mangekyo/kernel';
import { resolveBankDisplays } from '../views/workbook-presentation.ts';
import {
  bankExposureRequest, recordWorkbookExposureCommand, workbookPresentationType,
} from '../views/workbook-presentation-values.ts';

export default defineCommand({
  type: recordWorkbookExposureCommand, destructive: false, schema: { parse: bankExposureRequest },
  async write(ctx, { owner, items }) {
    const writes: FactWrite[] = [];
    for (const shown of await resolveBankDisplays(ctx.read, owner, items, 'question')) {
      const key = factId(stableId('bank-display', owner.id, shown.itemId, shown.id, String(shown.rev)));
      const exists = await ctx.read.fact(key, { mode: 'following' }).then(() => true).catch(error => {
        if (!isFactUnavailable(error)) throw error;
        return !isFactNotFound(error);
      });
      if (!exists) writes.push({
        kind: 'create', id: key, factType: workbookPresentationType, purpose: ['teaching'],
        data: { kind: 'bank_display', owner: shown.owner, itemId: shown.itemId, epoch: shown.epoch },
      });
    }
    return writes;
  },
});

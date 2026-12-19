import { defineCommand, factId, isFactNotFound, isFactUnavailable, stableId, type FactWrite } from '@mangekyo/kernel';
import { storagePurpose } from '../views/library-values.ts';
import { creation } from '../views/study-values.ts';
import { authorizeWorkbookPresentation, resolveBankDisplays } from '../views/workbook-presentation.ts';
import {
  presentationRequest, recordWorkbookPresentationCommand, workbookPresentationType,
} from '../views/workbook-presentation-values.ts';

export default defineCommand({
  type: recordWorkbookPresentationCommand, destructive: false, schema: creation(presentationRequest),
  async write(ctx, { id, data }) {
    const writes: FactWrite[] = [];
    if (data.kind !== 'classroom') {
      await authorizeWorkbookPresentation(ctx.read, data);
      writes.push({ kind: 'create', id, factType: workbookPresentationType, data, purpose: [storagePurpose] });
      if (data.kind !== 'question' || data.phase !== 'displayed') return writes;
    }
    const owner = data.kind === 'classroom' ? data.owner : data.paper;
    const items = data.kind === 'classroom' ? [data.itemId] : data.items;
    // 分批展示、刷新和同堂后续修订仍是同一题位。题目身份只能来自已呈递的固定版本。
    for (const shown of await resolveBankDisplays(ctx.read, owner, items, data.kind)) {
      const { itemId } = shown;
      const key = factId(stableId('bank-display', owner.id, itemId, shown.id, String(shown.rev)));
      const exists = await ctx.read.fact(key, { mode: 'following' }).then(() => true).catch(error => {
        if (!isFactUnavailable(error)) throw error;
        return !isFactNotFound(error);
      });
      if (!exists) writes.push({
        kind: 'create', id: key, factType: workbookPresentationType, purpose: ['teaching'],
        data: { kind: 'bank_display', owner: shown.owner, itemId, epoch: shown.epoch },
      });
    }
    return writes;
  },
});

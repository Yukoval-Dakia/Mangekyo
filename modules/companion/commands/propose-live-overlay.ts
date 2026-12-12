import { defineCommand } from '@mangekyo/kernel';
import { creation } from '@mangekyo/module-activity/views/study-values';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import proposal from '../facts/live-overlay-proposal.ts';

export default defineCommand({
  type: 'companion.proposeLiveOverlay', destructive: false, requiredPurpose: 'teaching',
  schema: creation(proposal.schema.parse),
  async write(ctx, { id, data }) {
    const attempt = await ctx.read.fact(data.attemptId, { mode: 'following' });
    if (attempt.type !== workbookAttemptType) throw new Error('提议须指向有效作答。');
    return [{ kind: 'create', id, data, factType: proposal.type, purpose: ['storage', 'teaching'] }];
  },
});

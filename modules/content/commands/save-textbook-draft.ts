import { defineCommand } from '@mangekyo/kernel';
import { contentConflict, contentInvalid, findFact, hasPurpose } from '../views/parse.ts';
import { applyTextbookRevision, rebuildTextbookDraft } from '../facts/textbook/revision.ts';
import { parseTextbookConflict, textbookConflictType } from '../views/textbook-edits.ts';
import { textbookPageFrom } from '../views/textbook-page.ts';
import { parseTextbookDraft } from './textbook/input.ts';

export default defineCommand({
  type: 'content.saveTextbookDraft',
  destructive: true,
  requiredPurpose: 'storage',
  schema: { parse: parseTextbookDraft },
  async write(ctx, { draftId, draft }) {
    const current = await ctx.read.fact(draft.id, { mode: 'following' });
    const currentPage = textbookPageFrom(current);
    const existing = await findFact(ctx.read, draftId);
    if (!existing && current.ref.rev === draft.expectedRev) {
      const data = await applyTextbookRevision(ctx, currentPage, draft, false);
      return [{ kind: 'correct', id: draft.id, expectedRev: draft.expectedRev, data }];
    }
    if (!hasPurpose(current.purpose, 'storage')) throw contentInvalid('教材冲突稿要求当前页允许私人存储用途。');
    let headRev = current.ref.rev;
    if (existing) {
      if (existing.type !== textbookConflictType) throw contentConflict('教材草稿标识已被使用。', 'draft_id_conflict');
      const saved = parseTextbookConflict(existing.value);
      if (saved.draft.id !== draft.id || saved.draft.expectedRev !== draft.expectedRev) {
        throw contentConflict('教材草稿所属页或基版本不符。', 'draft_base_mismatch');
      }
      if (draft.clientEditSeq <= saved.draft.clientEditSeq) throw contentConflict('教材草稿编辑序号已过时。', 'draft_seq_stale');
      headRev = saved.headRev;
    }
    await rebuildTextbookDraft(ctx, await ctx.read.fact(draft.id, { mode: 'pinned', rev: draft.expectedRev }), draft);
    const data = parseTextbookConflict({ headRev, draft });
    return existing
      ? [{ kind: 'correct', id: draftId, expectedRev: existing.ref.rev, data }]
      : [{ kind: 'create', id: draftId, factType: textbookConflictType, data, purpose: ['storage'] }];
  },
});

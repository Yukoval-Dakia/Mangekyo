import { defineCommand, type CommandContext, type FactId, type FactWrite, type Revision } from '@mangekyo/kernel';
import { compact, fields, jsonDeepEqual, key, list, pageId, record, revision } from '../views/parse.ts';
import { restoreSelectedBlocks, sameTextbookBlockPosition } from '../views/textbook-edits.ts';
import { checkTextbookBasis, parseTextbookPage, textbookPageFrom, verifyTextbookBodyReference, type TextbookPage } from '../views/textbook-page.ts';
import { readExclusiveGroupBasis } from '../views/textbook-undo-journal.ts';

function checkUndoHead(page: TextbookPage, applied: TextbookPage, blockIds: readonly string[], moveBlockIds: readonly string[]) {
  const blocks = new Map(page.blocks.map(block => [block.id, block]));
  for (const id of blockIds) {
    if (!jsonDeepEqual(blocks.get(id), applied.blocks.find(block => block.id === id)) || page.movedBlocks?.some(move => move.blockId === id)) {
      throw new Error(`教材块自采纳后已变更：${id}`);
    }
  }
  for (const id of moveBlockIds) if (!sameTextbookBlockPosition(applied, page, id)) throw new Error(`教材块位置自采纳后已变更：${id}`);
}

async function undoTextbookWrite(ctx: CommandContext, {
  id, expectedRev, priorRev, appliedRev = expectedRev, blockIds, moveBlockIds = [], pruneGroupBasis = false,
}: {
  id: FactId; expectedRev: Revision; priorRev: Revision | null; appliedRev?: Revision;
  blockIds?: readonly string[]; moveBlockIds?: readonly string[]; pruneGroupBasis?: boolean;
}): Promise<readonly FactWrite[]> {
  const snapshot = await ctx.read.fact(id, { mode: 'following' });
  if (snapshot.ref.rev !== expectedRev) throw new Error(`Fact revision conflict: ${id}`);
  const page = textbookPageFrom(snapshot);
  const unarchiving = page.archived === true && !blockIds && priorRev !== null && appliedRev === expectedRev &&
    !page.mergedInto && !page.movedBlocks?.length;
  if (page.archived && !unarchiving) throw new Error('教材已归档。');
  if (pruneGroupBasis && (!blockIds || appliedRev >= expectedRev)) throw new Error('教材来源撤回版本无效。');
  if (priorRev === null && expectedRev === 1 && appliedRev === expectedRev && !blockIds) {
    if (page.parentPageId && textbookPageFrom(await ctx.read.fact(page.parentPageId, { mode: 'following' })).movedBlocks?.some(move => move.pageId === id)) {
      throw new Error('教材拆分页不能单独撤回。');
    }
    return [{ kind: 'retract', id, expectedRev }];
  }
  if (priorRev === null || priorRev !== appliedRev - 1 || appliedRev > expectedRev || (appliedRev !== expectedRev && !blockIds)) {
    throw new Error('教材撤回版本无效。');
  }
  const previous = textbookPageFrom(await ctx.read.fact(id, { mode: 'pinned', rev: priorRev }));
  if (unarchiving && previous.archived) throw new Error('教材已归档。');
  const applied = appliedRev === expectedRev ? page : textbookPageFrom(await ctx.read.fact(id, { mode: 'pinned', rev: appliedRev }));
  if (!jsonDeepEqual(applied.movedBlocks, previous.movedBlocks) || !jsonDeepEqual(applied.mergedFrom, previous.mergedFrom)) {
    throw new Error('教材跨页移动不能单独撤回。');
  }
  if (blockIds) for (let rev = appliedRev + 1; rev <= expectedRev; rev++) {
    checkUndoHead(rev === expectedRev ? page : textbookPageFrom(await ctx.read.fact(id, { mode: 'pinned', rev: rev as Revision })), applied, blockIds, moveBlockIds);
  }
  let restored = blockIds ? restoreSelectedBlocks(page, previous, blockIds, moveBlockIds) : previous;
  if (pruneGroupBasis && blockIds) {
    const isExclusive = await readExclusiveGroupBasis(ctx.read, snapshot.ref, previous, applied, restored, appliedRev, blockIds);
    if (isExclusive) {
      const { basis, ...pageWithoutBasis } = restored;
      const retained = basis?.filter(entry => !isExclusive(entry));
      restored = retained?.length ? { ...pageWithoutBasis, basis: retained } : pageWithoutBasis;
    }
  }
  await checkTextbookBasis(ctx.read, restored.basis ?? []);
  const active = new Set(restored.blocks.map(block => block.id));
  const retiredBlockIds = [...new Set([
    ...(restored.retiredBlockIds ?? []), ...(page.retiredBlockIds ?? []), ...page.blocks.map(block => block.id),
  ])].filter(blockId => !active.has(blockId));
  for (const block of restored.blocks) if (!blockIds || blockIds.includes(block.id)) await verifyTextbookBodyReference(ctx, block.body);
  return [{ kind: 'correct', id, expectedRev: snapshot.ref.rev, data: parseTextbookPage({ ...restored, retiredBlockIds }) }];
}

export default defineCommand({
  type: 'content.undoTextbookWrite', destructive: true,
  schema: {
    parse(input: unknown) {
      const value = record(input);
      fields(value, 'id', 'expectedRev', 'priorRev', 'appliedRev', 'blockIds', 'moveBlockIds', 'pruneGroupBasis');
      const blockIds = value.blockIds === undefined ? undefined : list(value.blockIds).map(key);
      if (blockIds && (!blockIds.length || new Set(blockIds).size !== blockIds.length)) throw new Error('请选择不同的教材撤回块。');
      const moveBlockIds = value.moveBlockIds === undefined ? [] : list(value.moveBlockIds).map(key);
      if (moveBlockIds.some(id => !blockIds?.includes(id)) || new Set(moveBlockIds).size !== moveBlockIds.length) {
        throw new Error('撤回位置须指向已选的教材块。');
      }
      if (value.pruneGroupBasis !== undefined && (value.pruneGroupBasis !== true || !blockIds)) {
        throw new Error('撤回来源须指向完整教材插入组。');
      }
      return compact({
        id: pageId(value.id), expectedRev: revision(value.expectedRev),
        priorRev: value.priorRev === null ? null : revision(value.priorRev),
        appliedRev: value.appliedRev === undefined ? undefined : revision(value.appliedRev),
        blockIds, moveBlockIds: moveBlockIds.length ? moveBlockIds : undefined,
        pruneGroupBasis: value.pruneGroupBasis === true ? (true as const) : undefined,
      });
    },
  },
  write: undoTextbookWrite,
});

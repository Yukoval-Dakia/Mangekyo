import type { CommandContext, FactId, FactWrite, Revision } from '@mangekyo/kernel';
import { jsonDeepEqual } from './views/parse.ts';
import { pruneTextbookGroupBasis } from './textbook-undo-basis.ts';
import {
  checkTextbookBasis, parseTextbookPage, textbookPageFrom, verifyTextbookBodyReference,
  type TextbookBlock, type TextbookPage,
} from './views/textbook-page.ts';

function restoreSelectedBlocks(
  page: TextbookPage, previous: TextbookPage, blockIds: readonly string[], moveBlockIds: readonly string[],
) {
  const selected = new Set(blockIds);
  const before = new Map(previous.blocks.map(block => [block.id, block]));
  const after = new Map(page.blocks.map(block => [block.id, block]));
  for (const id of selected) if (!before.has(id) && !after.has(id)) throw new Error(`教材块不存在：${id}`);
  const reorder = new Set(moveBlockIds);
  const blocks: TextbookBlock[] = page.blocks.flatMap(block => {
    if (!selected.has(block.id)) return [block];
    const original = before.get(block.id);
    if (!original) return [];
    if (original.parentId !== block.parentId || reorder.has(block.id)) {
      reorder.add(block.id);
      return [];
    }
    return [original];
  });
  for (const [prevIdx, block] of previous.blocks.entries()) {
    if (!selected.has(block.id) || (after.has(block.id) && !reorder.has(block.id))) continue;
    const nextSibling = previous.blocks.slice(prevIdx + 1).find(s => s.parentId === block.parentId &&
      blocks.some(c => c.id === s.id && c.parentId === s.parentId));
    const idx = nextSibling ? blocks.findIndex(c => c.id === nextSibling.id) : blocks.length;
    blocks.splice(idx, 0, block);
  }
  return { ...page, blocks };
}

export function sameTextbookBlockPosition(before: TextbookPage, after: TextbookPage, id: string) {
  const parentId = before.blocks.find(block => block.id === id)?.parentId;
  const siblings = (page: TextbookPage) => page.blocks.filter(block => block.parentId === parentId).map(block => block.id);
  const previous = siblings(before);
  const current = siblings(after);
  const oldIndex = previous.indexOf(id);
  const newIndex = current.indexOf(id);
  if (oldIndex === -1 || newIndex === -1) return oldIndex === newIndex;
  const oldPred = new Set(previous.slice(0, oldIndex));
  const newPred = new Set(current.slice(0, newIndex));
  const retained = new Set(current);
  return previous.every(blockId => !retained.has(blockId) || oldPred.has(blockId) === newPred.has(blockId));
}

function checkUndoHead(page: TextbookPage, applied: TextbookPage, blockIds: readonly string[], moveBlockIds: readonly string[]) {
  const blocks = new Map(page.blocks.map(block => [block.id, block]));
  for (const id of blockIds) {
    if (!jsonDeepEqual(blocks.get(id), applied.blocks.find(block => block.id === id)) ||
        page.movedBlocks?.some(move => move.blockId === id)) {
      throw new Error(`教材块自采纳后已变更：${id}`);
    }
  }
  for (const id of moveBlockIds) {
    if (!sameTextbookBlockPosition(applied, page, id)) throw new Error(`教材块位置自采纳后已变更：${id}`);
  }
}

export async function undoTextbookWrite(ctx: CommandContext, {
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
    if (page.parentPageId) {
      const parent = textbookPageFrom(await ctx.read.fact(page.parentPageId, { mode: 'following' }));
      if (parent.movedBlocks?.some(move => move.pageId === id)) throw new Error('教材拆分页不能单独撤回。');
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
  if (blockIds) {
    for (let rev = appliedRev + 1; rev <= expectedRev; rev++) {
      const later = rev === expectedRev ? page : textbookPageFrom(await ctx.read.fact(id, { mode: 'pinned', rev: rev as Revision }));
      checkUndoHead(later, applied, blockIds, moveBlockIds);
    }
  }
  let restored = blockIds ? restoreSelectedBlocks(page, previous, blockIds, moveBlockIds) : previous;
  if (pruneGroupBasis && blockIds) {
    restored = await pruneTextbookGroupBasis(ctx.read, snapshot.ref, previous, applied, restored, appliedRev, blockIds);
  }
  await checkTextbookBasis(ctx.read, restored.basis ?? []);
  const active = new Set(restored.blocks.map(block => block.id));
  const retiredBlockIds = [...new Set([
    ...(restored.retiredBlockIds ?? []), ...(page.retiredBlockIds ?? []), ...page.blocks.map(block => block.id),
  ])].filter(blockId => !active.has(blockId));
  for (const block of restored.blocks) {
    if (!blockIds || blockIds.includes(block.id)) await verifyTextbookBodyReference(ctx, block.body);
  }
  return [{ kind: 'correct', id, expectedRev: snapshot.ref.rev, data: parseTextbookPage({ ...restored, retiredBlockIds }) }];
}

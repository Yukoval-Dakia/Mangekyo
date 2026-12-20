import {
  defineCommand, KernelCommandError, type CommandContext, type FactWrite, type Revision,
} from '@mangekyo/kernel';
import {
  compact, contentConflict, contentInvalid, fields, jsonDeepEqual, key, list, opt, pageId, record, revision,
} from '../views/parse.ts';
import { restoreSelectedBlocks, sameTextbookBlockPosition } from '../facts/textbook/revision.ts';
import { textbookPageFrom, type TextbookPage } from '../views/textbook-page.ts';
import { readExclusiveGroupBasis } from '../views/textbook-undo-journal.ts';
import { correctTextbookPage, verifyMovedContent } from './textbook/writes.ts';

function parseUndo(input: unknown) {
  const value = record(input);
  fields(value, 'id', 'expectedRev', 'priorRev', 'appliedRev', 'blockIds', 'moveBlockIds', 'pruneGroupBasis');
  const parseIds = (ids: unknown) => list(ids).map(key);
  const blockIds = opt(value.blockIds, parseIds);
  if (blockIds && (!blockIds.length || new Set(blockIds).size !== blockIds.length)) {
    throw contentInvalid('请选择不同的教材撤回块。');
  }
  const moveBlockIds = opt(value.moveBlockIds, parseIds) ?? [];
  if (moveBlockIds.some(id => !blockIds?.includes(id)) || new Set(moveBlockIds).size !== moveBlockIds.length) {
    throw contentInvalid('撤回位置须指向已选的教材块。');
  }
  if (value.pruneGroupBasis !== undefined && (value.pruneGroupBasis !== true || !blockIds)) {
    throw contentInvalid('撤回来源须指向完整教材插入组。');
  }
  return compact({
    id: pageId(value.id), expectedRev: revision(value.expectedRev),
    priorRev: value.priorRev === null ? null : revision(value.priorRev),
    appliedRev: opt(value.appliedRev, revision), blockIds, moveBlockIds: moveBlockIds.length ? moveBlockIds : undefined,
    pruneGroupBasis: value.pruneGroupBasis,
  });
}

function checkUndoHead(page: TextbookPage, applied: TextbookPage, blockIds: readonly string[], moveBlockIds: readonly string[]) {
  const blocks = new Map(page.blocks.map(block => [block.id, block]));
  for (const id of blockIds) {
    if (!jsonDeepEqual(blocks.get(id), applied.blocks.find(block => block.id === id)) || page.movedBlocks?.some(move => move.blockId === id)) {
      throw contentConflict(`教材块自采纳后已变更：${id}`, 'undo_block_changed');
    }
  }
  for (const id of moveBlockIds) {
    if (!sameTextbookBlockPosition(applied, page, id)) {
      throw contentConflict(`教材块位置自采纳后已变更：${id}`, 'undo_block_position_changed');
    }
  }
}

async function undoTextbookWrite(ctx: CommandContext, {
  id, expectedRev, priorRev, appliedRev = expectedRev, blockIds, moveBlockIds = [], pruneGroupBasis,
}: ReturnType<typeof parseUndo>): Promise<readonly FactWrite[]> {
  const snapshot = await ctx.read.fact(id, { mode: 'following' });
  if (snapshot.ref.rev !== expectedRev) {
    throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${id}`);
  }
  const page = textbookPageFrom(snapshot);
  const wholePage = !blockIds && appliedRev === expectedRev;
  if (page.archived && (!wholePage || priorRev === null || page.mergedInto || page.movedBlocks?.length)) {
    throw contentConflict('教材已归档。', 'page_archived');
  }
  if (pruneGroupBasis && (!blockIds || appliedRev >= expectedRev)) throw contentInvalid('教材来源撤回版本无效。');
  if (priorRev === null && expectedRev === 1 && wholePage) {
    if (page.parentPageId) {
      const parent = textbookPageFrom(await ctx.read.fact(page.parentPageId, { mode: 'following' }));
      if (parent.movedBlocks?.some(move => move.pageId === id)) throw contentConflict('教材拆分页不能单独撤回。', 'undo_blocked');
    }
    return [{ kind: 'retract', id, expectedRev }];
  }
  if (priorRev === null || priorRev !== appliedRev - 1 || (blockIds ? appliedRev > expectedRev : !wholePage)) {
    throw contentInvalid('教材撤回版本无效。');
  }
  const pageAt = async (rev: number) => rev === expectedRev ? page :
    textbookPageFrom(await ctx.read.fact(id, { mode: 'pinned', rev: rev as Revision }));
  const previous = await pageAt(priorRev);
  if (page.archived && previous.archived) throw contentConflict('教材已归档。', 'page_archived');
  const applied = await pageAt(appliedRev);
  if (!jsonDeepEqual(applied.movedBlocks, previous.movedBlocks) || !jsonDeepEqual(applied.mergedFrom, previous.mergedFrom)) {
    throw contentConflict('教材跨页移动不能单独撤回。', 'undo_blocked');
  }
  const restoreBlocks = async (ids: readonly string[]) => {
    for (let rev = appliedRev + 1; rev <= expectedRev; rev++) checkUndoHead(await pageAt(rev), applied, ids, moveBlockIds);
    const restored = restoreSelectedBlocks(page, previous, ids, moveBlockIds);
    if (!pruneGroupBasis) return restored;
    const isExclusive = await readExclusiveGroupBasis(ctx.read, snapshot.ref, previous, applied, restored, appliedRev, ids);
    if (!isExclusive) return restored;
    const { basis, ...pageWithoutBasis } = restored;
    const retained = basis?.filter(entry => !isExclusive(entry));
    return retained?.length ? { ...pageWithoutBasis, basis: retained } : pageWithoutBasis;
  };
  const restored = blockIds ? await restoreBlocks(blockIds) : previous;
  await verifyMovedContent(ctx, restored, blockIds ? restored.blocks.filter(block => blockIds.includes(block.id)) : restored.blocks);
  const active = new Set(restored.blocks.map(block => block.id));
  const retiredBlockIds = [...new Set([
    ...(restored.retiredBlockIds ?? []), ...(page.retiredBlockIds ?? []), ...page.blocks.map(block => block.id),
  ])].filter(blockId => !active.has(blockId));
  return [correctTextbookPage(snapshot, { ...restored, retiredBlockIds })];
}

export default defineCommand({
  type: 'content.undoTextbookWrite', destructive: true,
  schema: { parse: parseUndo },
  write: undoTextbookWrite,
});

import type { FactSnapshot } from '@mangekyo/kernel';
import { compact, contentConflict, contentInvalid } from '../../views/parse.ts';
import type { TextbookEdit, TextbookRevision } from '../../views/textbook-edits.ts';
import {
  checkTextbookBasis, checkTextbookTree, mergeTextbookBasis, parseTextbookBlockBody, requireTextbookBodyBasis,
  textbookPageFrom, verifyTextbookBodyReference, type TextbookBlock, type TextbookPage, type TextbookReadContext,
} from '../../views/textbook-page.ts';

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

function applyEdit(
  blocks: readonly TextbookBlock[], edit: Exclude<TextbookEdit, { kind: 'learner_reflection_pin' }>,
): readonly TextbookBlock[] {
  const existing = blocks.find(block => block.id === edit.blockId);
  if (existing && (edit.kind === 'insert' || edit.kind === 'insert_after')) {
    throw contentInvalid(`教材块已存在：${edit.blockId}`);
  }
  if (edit.kind === 'delete_block' || edit.kind === 'rewrite') {
    if (!existing) throw contentInvalid(`教材块不存在：${edit.blockId}`);
    if (edit.kind === 'rewrite') return blocks.map(block => block === existing ? { ...block, body: edit.body } : block);
    if (blocks.some(block => block.parentId === edit.blockId)) throw contentInvalid('教材块仍有子块，请先移出或删除子块。');
    return blocks.filter(block => block !== existing);
  }
  if (edit.kind === 'insert_after') {
    const index = blocks.findIndex(block => block.id === edit.afterId);
    const anchor = blocks[index];
    if (!anchor) throw contentInvalid(`教材插入锚点不存在：${edit.afterId}`);
    return [...blocks.slice(0, index + 1), { id: edit.blockId, parentId: anchor.parentId, body: edit.body }, ...blocks.slice(index + 1)];
  }
  if (edit.kind === 'replace_anchor') {
    if (existing?.body.kind !== 'text') throw contentInvalid('教材文本锚点必须位于正文块。');
    const before = existing.body.text;
    const start = before.indexOf(edit.anchor);
    if (start < 0 || before.indexOf(edit.anchor, start + 1) >= 0) throw contentInvalid('教材文本锚点必须恰好匹配一处。');
    const body = parseTextbookBlockBody({
      kind: 'text',
      text: before.slice(0, start) + edit.replacement + before.slice(start + edit.anchor.length),
    });
    return blocks.map(block => (block === existing ? { ...block, body } : block));
  }
  const body = edit.kind === 'insert' ? edit.body : existing?.body;
  if (!body) throw contentInvalid(`教材块不存在：${edit.blockId}`);
  const next = blocks.filter(block => block !== existing);
  const position = edit.beforeId === null ? next.length : next.findIndex(b => b.id === edit.beforeId && b.parentId === edit.parentId);
  if (position < 0) throw contentInvalid('插入位置必须是目标父块下的同级块。');
  next.splice(position, 0, { id: edit.blockId, parentId: edit.parentId, body });
  checkTextbookTree(next);
  return next;
}

export function applyTextbookEdit(page: TextbookPage, edit: TextbookEdit): TextbookPage {
  if (page.archived) throw contentConflict('教材已归档。', 'page_archived');
  if (edit.kind === 'learner_reflection_pin') {
    const prior = page.reflectionDecisions ?? [];
    if (!page.blocks.some(block => block.id === edit.blockId) || prior.some(item => item.sourceId === edit.sourceId)) {
      throw contentConflict('教材边注已变化。', 'reflection_changed');
    }
    return { ...page, reflectionDecisions: [...prior, edit] };
  }
  if (
    (edit.kind === 'insert' || edit.kind === 'insert_after') &&
    (page.retiredBlockIds?.includes(edit.blockId) || page.movedBlocks?.some(move => move.blockId === edit.blockId))
  ) {
    throw contentInvalid('教材块标识已经使用。');
  }
  const blocks = applyEdit(page.blocks, edit);
  return {
    ...page,
    blocks,
    ...compact({ retiredBlockIds: edit.kind === 'delete_block' ? [...(page.retiredBlockIds ?? []), edit.blockId] : undefined }),
  };
}

export function restoreSelectedBlocks(
  page: TextbookPage, previous: Pick<TextbookPage, 'blocks'>, blockIds: readonly string[], moveBlockIds: readonly string[],
) {
  const selected = new Set(blockIds);
  const before = new Map(previous.blocks.map(block => [block.id, block]));
  const after = new Map(page.blocks.map(block => [block.id, block]));
  for (const id of selected) if (!before.has(id) && !after.has(id)) throw contentInvalid(`教材块不存在：${id}`);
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

export async function checkedEdit(ctx: TextbookReadContext, page: TextbookPage, edit: TextbookEdit, basis: TextbookPage['basis']) {
  const next = applyTextbookEdit(page, edit);
  if (!('body' in edit)) return { next, source: null };
  if (basis) requireTextbookBodyBasis(edit.body, basis);
  return { next, source: await verifyTextbookBodyReference(ctx, edit.body) };
}

export async function applyTextbookRevision(
  ctx: TextbookReadContext,
  page: TextbookPage,
  input: TextbookRevision,
  checkBasis: boolean,
): Promise<TextbookPage> {
  const basis = input.basis && mergeTextbookBasis(page.basis, input.basis);
  if (basis && checkBasis) await checkTextbookBasis(ctx.read, basis);
  let next = page;
  for (const edit of input.edits) next = (await checkedEdit(ctx, next, edit, basis)).next;
  return { ...next, ...compact({ basis }) };
}

export async function readCopy(ctx: TextbookReadContext, fact: FactSnapshot) {
  const page = textbookPageFrom(fact);
  await checkTextbookBasis(ctx.read, page.basis ?? []);
  for (const block of page.blocks) await verifyTextbookBodyReference(ctx, block.body);
  return page;
}

export const rebuildTextbookDraft = async (ctx: TextbookReadContext, base: FactSnapshot, draft: TextbookRevision) =>
  applyTextbookRevision(ctx, await readCopy(ctx, base), draft, true);

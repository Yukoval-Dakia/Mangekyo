import { commandId, type CommandId, type FactId, type FactSnapshot, type LearnerId, type Revision } from '@mangekyo/kernel';
import { pushMapValue } from './content-guard.ts';
import { compact, editSequence, fields, key, list, opt, optionalKey, pageId, record, revision, text } from './parse.ts';
import { textbookUpdateSource, type TextbookUpdateSource } from './asset-contract.ts';
import { contentStableId } from './knowledge-entity.ts';
import {
  checkTextbookBasis, checkTextbookTree, locateTextbookBlock, mergeTextbookBasis, parseTextbookBasis,
  parseTextbookBlockBody, parseTextbookPage, requireTextbookBodyBasis, textbookPageFrom, verifyTextbookBodyReference,
  type TextbookBasis, type TextbookBlock, type TextbookBlockBody, type TextbookPage, type TextbookReadContext,
} from './textbook-page.ts';

type BlockPlacement = { readonly parentId: string | null; readonly beforeId: string | null };
export type TextbookEdit = { readonly blockId: string } & (
  | { readonly kind: 'rewrite'; readonly body: TextbookBlockBody }
  | ({ readonly kind: 'insert'; readonly body: TextbookBlockBody } & BlockPlacement)
  | ({ readonly kind: 'move' } & BlockPlacement)
  | { readonly kind: 'insert_after'; readonly afterId: string; readonly body: TextbookBlockBody }
  | { readonly kind: 'replace_anchor'; readonly anchor: string; readonly replacement: string }
  | { readonly kind: 'delete_block' }
);
export type TextbookRevision = {
  readonly id: FactId;
  readonly expectedRev: Revision;
  readonly clientEditSeq: number;
  readonly edits: readonly TextbookEdit[];
  readonly basis?: readonly TextbookBasis[];
  readonly updateSource?: TextbookUpdateSource;
};

export function textbookPositionAnchors(edit: TextbookEdit): readonly string[] {
  if (edit.kind === 'insert_after') return [edit.afterId];
  if (edit.kind === 'insert' || edit.kind === 'move') return [edit.parentId, edit.beforeId].filter(id => id !== null);
  return [];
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

export const changesTextbookPosition = (edit: TextbookEdit) =>
  edit.kind === 'insert' || edit.kind === 'insert_after' || edit.kind === 'move';

/** A position reference and the edit that creates, moves or removes that anchor are reviewed together. */
export function groupTextbookEdits(edits: readonly TextbookEdit[]) {
  const groups = new Map(edits.map(edit => [edit.blockId, new Set([edit.blockId])]));
  const positionTargets = new Set(
    edits.filter(edit => changesTextbookPosition(edit) || edit.kind === 'delete_block').map(edit => edit.blockId),
  );
  for (const edit of edits) {
    for (const anchor of textbookPositionAnchors(edit)) {
      if (!positionTargets.has(anchor)) continue;
      const [group, dependency] = [groups.get(edit.blockId)!, groups.get(anchor)!];
      if (group === dependency) continue;
      for (const id of dependency) {
        group.add(id);
        groups.set(id, group);
      }
    }
  }
  const ordered = new Map<Set<string>, TextbookEdit[]>();
  for (const edit of edits) pushMapValue(ordered, groups.get(edit.blockId)!, edit);
  return [...ordered.values()];
}

function withKeys<T>(value: Record<string, unknown>, keys: readonly string[], build: () => T): T {
  fields(value, ...keys);
  return build();
}

function parseEdit(input: unknown): TextbookEdit {
  const value = record(input);
  const blockId = key(value.blockId);
  switch (value.kind) {
    case 'rewrite':
      return withKeys(value, ['kind', 'blockId', 'body'], () => ({ kind: 'rewrite', blockId, body: parseTextbookBlockBody(value.body) }));
    case 'insert':
    case 'move': {
      const { kind } = value;
      fields(value, 'kind', 'blockId', 'parentId', 'beforeId', ...(kind === 'insert' ? ['body'] : []));
      const placement = { blockId, parentId: optionalKey(value.parentId), beforeId: optionalKey(value.beforeId) };
      return kind === 'move' ? { kind, ...placement } : { kind, ...placement, body: parseTextbookBlockBody(value.body) };
    }
    case 'insert_after':
      return withKeys(value, ['kind', 'blockId', 'afterId', 'body'], () => ({
        kind: 'insert_after',
        blockId,
        afterId: key(value.afterId),
        body: parseTextbookBlockBody(value.body),
      }));
    case 'replace_anchor':
      return withKeys(value, ['kind', 'blockId', 'anchor', 'replacement'], () => ({
        kind: 'replace_anchor',
        blockId,
        anchor: text(value.anchor, '教材锚点'),
        replacement: text(value.replacement, '教材替换正文', true),
      }));
    case 'delete_block':
      return withKeys(value, ['kind', 'blockId'], () => ({ kind: 'delete_block', blockId }));
    default:
      throw new Error('教材编辑类型无效。');
  }
}

export function parseTextbookRevision(input: unknown): TextbookRevision {
  const value = record(input);
  fields(value, 'id', 'expectedRev', 'clientEditSeq', 'edits', 'basis', 'updateSource');
  const edits = list(value.edits).map(parseEdit);
  if (!edits.length) throw new Error('教材修订必须包含编辑。');
  if (new Set(edits.map(edit => edit.blockId)).size !== edits.length) throw new Error('同一教材修订内每个块只能编辑一次。');
  return {
    id: pageId(value.id),
    expectedRev: revision(value.expectedRev),
    clientEditSeq: editSequence(value.clientEditSeq),
    edits,
    ...compact({ basis: opt(value.basis, parseTextbookBasis), updateSource: opt(value.updateSource, textbookUpdateSource) }),
  };
}

export function parseSavePage(input: Record<string, unknown>) {
  if (input.ref === undefined) {
    fields(input, 'title', 'content', 'blocks', 'tags', 'links');
    if ((input.content === undefined) === (input.blocks === undefined)) throw new Error('新建时请选正文或结构块。');
    const blocks = input.blocks ?? [{ id: 'intro', parentId: null, body: { kind: 'text', text: input.content } }];
    if (!Array.isArray(blocks) || !blocks.length || blocks.length > 64) throw new Error('请提供 1–64 个教材块。');
    return { kind: 'create' as const, page: parseTextbookPage({ title: input.title, blocks, ...compact({ tags: input.tags }) }) };
  }
  fields(input, 'ref', 'expected_rev', 'patch', 'links');
  const patch = list(input.patch);
  if (!patch.length || patch.length > 24) throw new Error('每次修改请提供 1–24 项局部差异。');
  const body = (content: unknown) => (typeof content === 'string' ? { kind: 'text', text: content } : content);
  const edits = patch.map(item => {
    const value = record(item);
    const target = key(value.target);
    switch (value.op) {
      case 'replace_block':
        return withKeys(value, ['op', 'target', 'content'], () =>
          parseEdit({ kind: 'rewrite', blockId: target, body: body(value.content) }),
        );
      case 'insert_after':
        return withKeys(value, ['op', 'target', 'block_id', 'content'], () =>
          parseEdit({ kind: 'insert_after', blockId: value.block_id, afterId: target, body: body(value.content) }),
        );
      case 'replace_anchor':
        return withKeys(value, ['op', 'target', 'anchor', 'content'], () =>
          parseEdit({ kind: 'replace_anchor', blockId: target, anchor: value.anchor, replacement: value.content }),
        );
      case 'delete_block':
        return withKeys(value, ['op', 'target'], () => parseEdit({ kind: 'delete_block', blockId: target }));
      case 'move_block':
        return withKeys(value, ['op', 'target', 'parent_id', 'before_id'], () =>
          parseEdit({ kind: 'move', blockId: target, parentId: value.parent_id, beforeId: value.before_id }),
        );
      case 'insert_block':
        return withKeys(value, ['op', 'target', 'parent_id', 'before_id', 'content'], () =>
          parseEdit({ kind: 'insert', blockId: target, parentId: value.parent_id, beforeId: value.before_id, body: body(value.content) }),
        );
      default:
        throw new Error('教材 patch 操作无效。');
    }
  });
  return { kind: 'patch' as const, ref: text(input.ref, '页引用'), expectedRev: opt(input.expected_rev, revision), edits };
}

function applyEdit(blocks: readonly TextbookBlock[], edit: TextbookEdit): readonly TextbookBlock[] {
  const existing = blocks.find(block => block.id === edit.blockId);
  if (edit.kind === 'delete_block') {
    if (!existing) throw new Error(`教材块不存在：${edit.blockId}`);
    if (blocks.some(block => block.parentId === edit.blockId)) throw new Error('教材块仍有子块，请先移出或删除子块。');
    return blocks.filter(block => block !== existing);
  }
  if (edit.kind === 'insert_after') {
    if (existing) throw new Error(`教材块已存在：${edit.blockId}`);
    const index = blocks.findIndex(block => block.id === edit.afterId);
    const anchor = blocks[index];
    if (!anchor) throw new Error(`教材插入锚点不存在：${edit.afterId}`);
    return [...blocks.slice(0, index + 1), { id: edit.blockId, parentId: anchor.parentId, body: edit.body }, ...blocks.slice(index + 1)];
  }
  if (edit.kind === 'replace_anchor') {
    if (existing?.body.kind !== 'text') throw new Error('教材文本锚点必须位于正文块。');
    const before = existing.body.text;
    const start = before.indexOf(edit.anchor);
    if (start < 0 || before.indexOf(edit.anchor, start + 1) >= 0) throw new Error('教材文本锚点必须恰好匹配一处。');
    const body = parseTextbookBlockBody({
      kind: 'text',
      text: before.slice(0, start) + edit.replacement + before.slice(start + edit.anchor.length),
    });
    return blocks.map(block => (block === existing ? { ...block, body } : block));
  }
  if (edit.kind === 'rewrite') {
    if (!existing) throw new Error(`教材块不存在：${edit.blockId}`);
    return blocks.map(block => (block === existing ? { ...block, body: edit.body } : block));
  }
  if (edit.kind === 'insert' && existing) throw new Error(`教材块已存在：${edit.blockId}`);
  const body = edit.kind === 'insert' ? edit.body : existing?.body;
  if (!body) throw new Error(`教材块不存在：${edit.blockId}`);
  const next = blocks.filter(block => block !== existing);
  const position = edit.beforeId === null ? next.length : next.findIndex(b => b.id === edit.beforeId && b.parentId === edit.parentId);
  if (position < 0) throw new Error('插入位置必须是目标父块下的同级块。');
  next.splice(position, 0, { id: edit.blockId, parentId: edit.parentId, body });
  checkTextbookTree(next);
  return next;
}

export function applyTextbookEdit(page: TextbookPage, edit: TextbookEdit): TextbookPage {
  if (page.archived) throw new Error('教材已归档。');
  if (
    (edit.kind === 'insert' || edit.kind === 'insert_after') &&
    (page.retiredBlockIds?.includes(edit.blockId) || page.movedBlocks?.some(move => move.blockId === edit.blockId))
  ) {
    throw new Error('教材块标识已经使用。');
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

async function checkedEdit(ctx: TextbookReadContext, page: TextbookPage, edit: TextbookEdit, basis: TextbookPage['basis']) {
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

type EditReview = { readonly edit: TextbookEdit; readonly before: ReturnType<typeof locateTextbookBlock> } & (
  | {
      readonly state: 'ready';
      readonly after: ReturnType<typeof locateTextbookBlock>;
      readonly source: Awaited<ReturnType<typeof verifyTextbookBodyReference>>;
    }
  | { readonly state: 'invalid'; readonly reason: string }
);

export async function previewTextbookRevision(ctx: TextbookReadContext, input: unknown, orderedGroup = false) {
  const { preview } = await reviewRevision(ctx, parseTextbookRevision(input), orderedGroup ? 'ordered' : 'grouped');
  return preview;
}

export const previewTextbookProposal = (ctx: TextbookReadContext, input: TextbookRevision) => reviewRevision(ctx, input, 'proposal');

async function reviewRevision(ctx: TextbookReadContext, revInput: TextbookRevision, mode: 'ordered' | 'grouped' | 'proposal') {
  const snapshot = await ctx.read.fact(revInput.id, { mode: 'pinned', rev: revInput.expectedRev });
  const basePage = textbookPageFrom(snapshot);
  if (mode === 'proposal') await checkTextbookBasis(ctx.read, [...(basePage.basis ?? []), ...(revInput.basis ?? [])]);
  const basis = revInput.basis && mergeTextbookBasis(basePage.basis, revInput.basis);
  const results = new Map<string, EditReview>();
  for (const group of mode === 'ordered' ? [revInput.edits] : groupTextbookEdits(revInput.edits)) {
    let page = basePage;
    for (const edit of group) {
      const before = locateTextbookBlock(page.blocks, edit.blockId);
      try {
        const { next, source } = await checkedEdit(ctx, page, edit, basis);
        results.set(edit.blockId, { edit, before, state: 'ready', after: locateTextbookBlock(next.blocks, edit.blockId), source });
        page = next;
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        results.set(edit.blockId, { edit, before, state: 'invalid', reason: error.message });
      }
    }
  }
  const preview = {
    base: snapshot.ref,
    accessEpoch: snapshot.accessEpoch,
    clientEditSeq: revInput.clientEditSeq,
    items: revInput.edits.map(edit => results.get(edit.blockId)!),
    ...compact({ basis: revInput.basis }),
  };
  return { basePage, preview };
}

export function selectTextbookEdits(
  preview: Awaited<ReturnType<typeof previewTextbookRevision>>,
  blockIds: readonly string[],
): TextbookRevision {
  const selected = new Set(blockIds);
  const items = preview.items.filter(item => selected.has(item.edit.blockId));
  if (!items.length || items.length !== blockIds.length || items.some(item => item.state !== 'ready')) {
    throw new Error('请选择有效且不重复的教材块差异。');
  }
  const created = new Set(preview.items.filter(item => item.before === null).map(item => item.edit.blockId));
  for (const item of items) {
    if (textbookPositionAnchors(item.edit).some(anchor => created.has(anchor) && !selected.has(anchor))) {
      throw new Error('请一并选择所依赖的新增父块或前置块。');
    }
  }
  return {
    id: preview.base.id,
    expectedRev: preview.base.rev,
    clientEditSeq: preview.clientEditSeq,
    edits: items.map(item => item.edit),
    ...compact({ basis: preview.basis }),
  };
}

export function checkTargets(
  base: ReturnType<typeof textbookPageFrom>, current: ReturnType<typeof textbookPageFrom>,
  edits: TextbookRevision['edits'],
) {
  if (current.archived) throw new Error('教材已归档。');
  const baseById = new Map(base.blocks.map(b => [b.id, b]));
  const currentById = new Map(current.blocks.map(b => [b.id, b]));
  const inserted = new Set<string>();
  for (const edit of edits) {
    const isInsert = edit.kind === 'insert' || edit.kind === 'insert_after';
    if (JSON.stringify(baseById.get(edit.blockId)) !== JSON.stringify(currentById.get(edit.blockId)) ||
        (edit.kind === 'move' && !sameTextbookBlockPosition(base, current, edit.blockId)) ||
        (isInsert && (current.retiredBlockIds?.includes(edit.blockId) || current.movedBlocks?.some(move => move.blockId === edit.blockId)))) {
      throw new Error(`教材差异的目标已变更：${edit.blockId}`);
    }
    for (const id of textbookPositionAnchors(edit)) {
      if (inserted.has(id)) continue;
      const original = baseById.get(id);
      const latest = currentById.get(id);
      if (!original || !latest || original.parentId !== latest.parentId) throw new Error(`教材差异的位置已变更：${id}`);
    }
    if (isInsert) inserted.add(edit.blockId);
  }
}

export function rebaseTextbookProposal(
  base: ReturnType<typeof textbookPageFrom>, current: ReturnType<typeof textbookPageFrom>,
  currentRev: TextbookRevision['expectedRev'], revision: TextbookRevision,
): TextbookRevision {
  if (currentRev === revision.expectedRev) return revision;
  checkTargets(base, current, revision.edits);
  return { ...revision, expectedRev: currentRev };
}

export function filterRebasedPreviewItems(
  base: ReturnType<typeof textbookPageFrom>, current: ReturnType<typeof textbookPageFrom>,
  items: Awaited<ReturnType<typeof previewTextbookRevision>>['items'],
) {
  const byId = new Map(items.map(item => [item.edit.blockId, item]));
  const updated = new Map(byId);
  for (const group of groupTextbookEdits(items.map(item => item.edit))) {
    const checked: TextbookRevision['edits'][number][] = [];
    for (const edit of group) {
      const item = byId.get(edit.blockId)!;
      if (item.state !== 'ready') continue;
      try {
        checkTargets(base, current, [...checked, edit]);
        checked.push(edit);
      } catch (error) {
        updated.set(edit.blockId, { edit, before: item.before, state: 'invalid', reason: error instanceof Error ? error.message : '教材已更新。' });
      }
    }
  }
  const next = items.map(item => updated.get(item.edit.blockId)!);
  return { items: next, rebaseable: next.some(item => item.state === 'ready') };
}

export const textbookConflictType = 'content.textbookConflict';

export function parseTextbookConflict(input: unknown) {
  const value = record(input);
  fields(value, 'headRev', 'draft');
  const headRev = revision(value.headRev);
  const draft = parseTextbookRevision(value.draft);
  if (headRev <= draft.expectedRev) throw new Error('教材冲突需要一个更新的当前版本。');
  return { headRev, draft };
}

async function readCopy(ctx: TextbookReadContext, fact: FactSnapshot) {
  const page = textbookPageFrom(fact);
  await checkTextbookBasis(ctx.read, page.basis ?? []);
  for (const block of page.blocks) await verifyTextbookBodyReference(ctx, block.body);
  return page;
}

export const rebuildTextbookDraft = async (ctx: TextbookReadContext, base: FactSnapshot, draft: TextbookRevision) =>
  applyTextbookRevision(ctx, await readCopy(ctx, base), draft, true);

export async function openTextbookConflict(ctx: TextbookReadContext, id: FactSnapshot['ref']['id']) {
  const conflict = await ctx.read.fact(id, { mode: 'following' });
  if (conflict.type !== textbookConflictType) throw new Error('目标事实不是教材冲突稿。');
  const { headRev, draft } = parseTextbookConflict(conflict.value);
  const base = await ctx.read.fact(draft.id, { mode: 'pinned', rev: draft.expectedRev });
  const saved = await ctx.read.fact(draft.id, { mode: 'pinned', rev: headRev });
  const [savedPage, draftPage] = await Promise.all([readCopy(ctx, saved), rebuildTextbookDraft(ctx, base, draft)]);
  return {
    ref: conflict.ref, base: base.ref, saved: { ref: saved.ref, page: savedPage },
    draft: { page: draftPage, clientEditSeq: draft.clientEditSeq, edits: draft.edits },
  };
}

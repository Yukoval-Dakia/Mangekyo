import type { FactId, FactSnapshot, Revision } from '@mangekyo/kernel';
import { checkedEdit, readCopy, rebuildTextbookDraft, sameTextbookBlockPosition } from '../facts/textbook/revision.ts';
import { stickyTextbookBlocks } from './textbook-elastic.ts';
import { pushMapValue } from './content-guard.ts';
import {
  compact, contentConflict, contentInvalid, editSequence, fields, key, list, opt, optionalKey, pageId, record,
  revision, text, uniqueList,
} from './parse.ts';
import { parseReflectionDecision, textbookUpdateSource, type ReflectionDecision, type TextbookUpdateSource } from './asset-contract.ts';
import {
  checkTextbookBasis, locateTextbookBlock, mergeTextbookBasis, parseTextbookBasis,
  parseTextbookBlockBody, parseTextbookPage, textbookPageFrom, verifyTextbookBodyReference,
  type TextbookBasis, type TextbookBlockBody, type TextbookPage, type TextbookReadContext,
} from './textbook-page.ts';

type BlockPlacement = { readonly parentId: string | null; readonly beforeId: string | null };
export type TextbookEdit = { readonly blockId: string } & (
  | ReflectionDecision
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

export function stickyEditCheck(page: TextbookPage) {
  const sticky = stickyTextbookBlocks(page);
  const parents = new Map(page.blocks.map(block => [block.id, block.parentId]));
  const protectedMoves = new Set<string>();
  for (const id of sticky) {
    let parent = parents.get(id);
    while (parent && !protectedMoves.has(parent)) {
      protectedMoves.add(parent);
      parent = parents.get(parent);
    }
  }
  return (edit: TextbookEdit) => sticky.has(edit.blockId)
    || textbookPositionAnchors(edit).some(id => sticky.has(id))
    || (edit.kind === 'move' && protectedMoves.has(edit.blockId));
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
    case 'learner_reflection_pin': return parseReflectionDecision(value);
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
      throw contentInvalid('教材编辑类型无效。');
  }
}

export function parseTextbookRevision(input: unknown): TextbookRevision {
  const value = record(input);
  fields(value, 'id', 'expectedRev', 'clientEditSeq', 'edits', 'basis', 'updateSource');
  const edits = list(value.edits).map(parseEdit);
  if (edits.length > 1 && edits.some(edit => edit.kind === 'learner_reflection_pin')) {
    throw contentInvalid('教材边注须单独确认。');
  }
  if (!edits.length) throw contentInvalid('教材修订必须包含编辑。');
  uniqueList(edits, edit => edit.blockId, '同一教材修订的块标识');
  return {
    id: pageId(value.id),
    expectedRev: revision(value.expectedRev),
    clientEditSeq: editSequence(value.clientEditSeq),
    edits,
    ...compact({ basis: opt(value.basis, parseTextbookBasis), updateSource: opt(value.updateSource, textbookUpdateSource) }),
  };
}

const positionedEdit = (edit: TextbookEdit) => edit.kind === 'move' || edit.kind === 'insert';

export function parseSavePage(input: Record<string, unknown>) {
  if (input.ref === undefined) {
    fields(input, 'title', 'content', 'blocks', 'tags', 'links');
    if ((input.content === undefined) === (input.blocks === undefined)) throw contentInvalid('新建时请选正文或结构块。');
    const blocks = input.blocks ?? [{ id: 'intro', parentId: null, body: { kind: 'text', text: input.content } }];
    if (!Array.isArray(blocks) || !blocks.length || blocks.length > 64) throw contentInvalid('请提供 1–64 个教材块。');
    return { kind: 'create' as const, page: parseTextbookPage({ title: input.title, blocks, ...compact({ tags: input.tags }) }) };
  }
  fields(input, 'ref', 'expected_rev', 'patch', 'links');
  const patch = list(input.patch);
  if (!patch.length || patch.length > 24) throw contentInvalid('每次修改请提供 1–24 项局部差异。');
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
        throw contentInvalid('教材 patch 操作无效。');
    }
  });
  uniqueList(edits, edit => edit.blockId, '同一教材修订的块标识');
  const positioned = edits.some(positionedEdit);
  return { kind: 'patch' as const, ref: text(input.ref, '页引用'), expectedRev: opt(input.expected_rev, revision), edits, positioned };
}

type BlockPosition = ReturnType<typeof locateTextbookBlock<TextbookBlockBody>>;
type EditReview = { readonly edit: TextbookEdit; readonly before: BlockPosition } & (
  | {
      readonly state: 'ready';
      readonly after: BlockPosition;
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
  // A move may free a container for a later deletion without naming that container as a destination.
  const ordered = mode === 'ordered' || (mode === 'proposal' && revInput.edits.some(positionedEdit));
  for (const group of ordered ? [revInput.edits] : groupTextbookEdits(revInput.edits)) {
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

export function defaultTextbookBlockIds(items: readonly (EditReview & { readonly sticky?: boolean })[]) {
  // Only additive edits can be accepted without reviewing existing content block by block.
  if (!items.length || items.some(({ state, sticky, edit }) =>
    state !== 'ready' || sticky || (edit.kind !== 'insert' && edit.kind !== 'insert_after'))) {
    throw contentInvalid('教材差异需要逐块核对，请明确选择要采纳的块。');
  }
  return items.map(({ edit }) => edit.blockId);
}

export function selectTextbookEdits(
  preview: Awaited<ReturnType<typeof previewTextbookRevision>>,
  blockIds: readonly string[],
): TextbookRevision {
  const selected = new Set(blockIds);
  const items = preview.items.filter(item => selected.has(item.edit.blockId));
  if (!items.length || items.length !== blockIds.length || items.some(item => item.state !== 'ready')) {
    throw contentInvalid('请选择有效且不重复的教材块差异。');
  }
  const created = new Set(preview.items.filter(item => item.before === null).map(item => item.edit.blockId));
  for (const item of items) {
    if (textbookPositionAnchors(item.edit).some(anchor => created.has(anchor) && !selected.has(anchor))) {
      throw contentInvalid('请一并选择所依赖的新增父块或前置块。');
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

function targetCheck(base: TextbookPage, current: TextbookPage) {
  const baseById = new Map(base.blocks.map(b => [b.id, b]));
  const currentById = new Map(current.blocks.map(b => [b.id, b]));
  const inserted = new Set<string>();
  return (edit: TextbookEdit) => {
    if (current.archived) throw contentConflict('教材已归档。', 'page_archived');
    const isInsert = edit.kind === 'insert' || edit.kind === 'insert_after';
    if (JSON.stringify(baseById.get(edit.blockId)) !== JSON.stringify(currentById.get(edit.blockId)) ||
        (edit.kind === 'move' && !sameTextbookBlockPosition(base, current, edit.blockId)) ||
        (isInsert && (current.retiredBlockIds?.includes(edit.blockId) || current.movedBlocks?.some(move => move.blockId === edit.blockId)))) {
      throw contentConflict(`教材差异的目标已变更：${edit.blockId}`, 'diff_target_changed');
    }
    for (const id of textbookPositionAnchors(edit)) {
      if (inserted.has(id)) continue;
      const original = baseById.get(id);
      const latest = currentById.get(id);
      if (!original || !latest || original.parentId !== latest.parentId) {
        throw contentConflict(`教材差异的位置已变更：${id}`, 'diff_position_changed');
      }
    }
    if (isInsert) inserted.add(edit.blockId);
  };
}

export function checkTargets(base: TextbookPage, current: TextbookPage, edits: TextbookRevision['edits']) {
  if (current.archived) throw contentConflict('教材已归档。', 'page_archived');
  edits.forEach(targetCheck(base, current));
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
  // Revision IDs are unique. Only earlier successful insertions can satisfy a missing anchor.
  const check = targetCheck(base, current);
  const next = items.map((item): EditReview => {
    if (item.state !== 'ready') return item;
    try {
      check(item.edit);
      return item;
    } catch (error) {
      const reason = error instanceof Error ? error.message : '教材已更新。';
      return { edit: item.edit, before: item.before, state: 'invalid', reason };
    }
  });
  return { items: next, rebaseable: next.some(item => item.state === 'ready') };
}

export const textbookConflictType = 'content.textbookConflict';

export function parseTextbookConflict(input: unknown) {
  const value = record(input);
  fields(value, 'headRev', 'draft');
  const headRev = revision(value.headRev);
  const draft = parseTextbookRevision(value.draft);
  if (headRev <= draft.expectedRev) throw contentInvalid('教材冲突需要一个更新的当前版本。');
  return { headRev, draft };
}

export async function openTextbookConflict(ctx: TextbookReadContext, id: FactSnapshot['ref']['id']) {
  const conflict = await ctx.read.fact(id, { mode: 'following' });
  if (conflict.type !== textbookConflictType) throw contentInvalid('目标事实不是教材冲突稿。');
  const { headRev, draft } = parseTextbookConflict(conflict.value);
  const base = await ctx.read.fact(draft.id, { mode: 'pinned', rev: draft.expectedRev });
  const saved = await ctx.read.fact(draft.id, { mode: 'pinned', rev: headRev });
  const [savedPage, draftPage] = await Promise.all([readCopy(ctx, saved), rebuildTextbookDraft(ctx, base, draft)]);
  return {
    original: textbookPageFrom(base).blocks.find(block => block.id === draft.edits[0]?.blockId) ?? null,
    ref: conflict.ref, base: base.ref, saved: { ref: saved.ref, page: savedPage },
    draft: { page: draftPage, clientEditSeq: draft.clientEditSeq, edits: draft.edits },
  };
}

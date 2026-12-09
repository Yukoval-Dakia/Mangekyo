import { defineCommand, type CommandContext, type FactSnapshot, type FactWrite } from '@mangekyo/kernel';
import { compact, fields, findFact, hasPurpose, key, list, pageId, record, revision, text } from './views/parse.ts';
import { applyTextbookRevision, parseTextbookRevision, type TextbookRevision } from './textbook-edits.ts';
import {
  checkTextbookBasis, mergeTextbookBasis, parseTextbookPage, textbookPageFrom, textbookPageType, verifyTextbookBodyReference,
  type TextbookBlock, type TextbookPage, type TextbookReadContext,
} from './views/textbook-page.ts';

export function parseTextbookHead(input: unknown) {
  const value = record(input);
  fields(value, 'id', 'expectedRev');
  return { id: pageId(value.id), expectedRev: revision(value.expectedRev) };
}

export async function readTextbookHead(ctx: CommandContext, head: ReturnType<typeof parseTextbookHead>) {
  const snapshot = await ctx.read.fact(head.id, { mode: 'following' });
  if (snapshot.ref.rev !== head.expectedRev) throw new Error(`Fact revision conflict: ${head.id}`);
  const page = textbookPageFrom(snapshot);
  if (page.archived) throw new Error('教材已归档。');
  return { snapshot, page };
}

const revise = (snapshot: FactSnapshot, page: TextbookPage): FactWrite =>
  ({ kind: 'correct', id: snapshot.ref.id, expectedRev: snapshot.ref.rev, data: parseTextbookPage(page) });

export async function archiveTextbookPage(ctx: CommandContext, input: ReturnType<typeof parseTextbookHead>) {
  const { snapshot, page } = await readTextbookHead(ctx, input);
  return [revise(snapshot, { ...page, archived: true })];
}

// 保留：待接线功能，勿为行数删除（Owner 2026-12-10 纪律）
export function parseMergeTextbookPages(input: unknown) {
  const value = record(input);
  fields(value, 'target', 'sources');
  const target = parseTextbookHead(value.target);
  const sources = list(value.sources).map(parseTextbookHead);
  if (!sources.length || new Set([target.id, ...sources.map(source => source.id)]).size !== sources.length + 1) {
    throw new Error('教材合并需要至少一个不同的来源页。');
  }
  return { target, sources };
}

function reserveMovedBlockIds(page: TextbookPage, sourceId: string, used: Set<string>) {
  const ids = new Map<string, string>();
  for (const { id } of page.blocks) if (!used.has(id)) {
    ids.set(id, id);
    used.add(id);
  }
  for (const { id } of page.blocks) {
    if (ids.has(id)) continue;
    const prefix = `${sourceId}-${id.slice(0, 80)}`;
    let assigned = prefix;
    for (let suffix = 1; used.has(assigned); suffix++) assigned = `${prefix}-${suffix}`;
    ids.set(id, assigned);
    used.add(assigned);
  }
  return ids;
}

async function verifyMovedContent(ctx: CommandContext, page: TextbookPage, blocks = page.blocks) {
  await checkTextbookBasis(ctx.read, page.basis ?? []);
  for (const block of blocks) await verifyTextbookBodyReference(ctx, block.body);
}

export async function mergeTextbookPages(ctx: CommandContext, input: ReturnType<typeof parseMergeTextbookPages>) {
  const target = await readTextbookHead(ctx, input.target);
  await checkTextbookBasis(ctx.read, target.page.basis ?? []);
  let basis = target.page.basis;
  const tags = new Set(target.page.tags);
  const blocks = [...target.page.blocks];
  const used = new Set([
    ...blocks.map(b => b.id), ...(target.page.retiredBlockIds ?? []),
    ...(target.page.movedBlocks ?? []).map(move => move.blockId),
  ]);
  const writes: FactWrite[] = [];
  for (const source of input.sources) {
    const { snapshot, page } = await readTextbookHead(ctx, source);
    if (snapshot.purpose.length !== target.snapshot.purpose.length ||
        snapshot.purpose.some(purpose => !target.snapshot.purpose.includes(purpose))) {
      throw new Error('教材合并要求来源页与目标页的用途一致。');
    }
    await verifyMovedContent(ctx, page);
    if (page.basis) basis = mergeTextbookBasis(basis, page.basis);
    for (const tag of page.tags ?? []) tags.add(tag);
    const ids = reserveMovedBlockIds(page, source.id, used);
    for (const block of page.blocks) {
      blocks.push({ ...block, id: ids.get(block.id)!, parentId: block.parentId === null ? null : ids.get(block.parentId)! });
    }
    const movedBlocks = [...(page.movedBlocks ?? []), ...page.blocks.map(block => ({
      blockId: block.id, pageId: input.target.id,
      ...compact({ targetBlockId: ids.get(block.id) === block.id ? undefined : ids.get(block.id) }),
    }))];
    writes.push(revise(snapshot, { ...page, blocks: [], archived: true, mergedInto: input.target.id, movedBlocks }));
  }
  return [revise(target.snapshot, {
    ...target.page, blocks, mergedFrom: [...(target.page.mergedFrom ?? []), ...input.sources.map(s => s.id)],
    ...compact({ basis, tags: tags.size ? [...tags] : undefined }),
  }), ...writes];
}

export function parseSplitTextbookPage(input: unknown) {
  const value = record(input);
  fields(value, 'source', 'newId', 'title', 'blockIds');
  const source = parseTextbookHead(value.source);
  const newId = pageId(value.newId);
  const blockIds = list(value.blockIds).map(key);
  if (newId === source.id || !blockIds.length || new Set(blockIds).size !== blockIds.length) {
    throw new Error('教材拆分需要一个新页与不同的块标识。');
  }
  return { source, newId, title: text(value.title, '标题'), blockIds };
}

function selectSubtrees(blocks: readonly TextbookBlock[], selected: Set<string>) {
  const byId = new Map(blocks.map(block => [block.id, block]));
  for (const id of selected) if (!byId.has(id)) throw new Error(`教材块不存在：${id}`);
  return blocks.filter(block => {
    for (let id: string | null = block.id; id !== null; id = byId.get(id)!.parentId) if (selected.has(id)) return true;
    return false;
  });
}

export async function splitTextbookPage(ctx: CommandContext, input: ReturnType<typeof parseSplitTextbookPage>) {
  const { snapshot, page } = await readTextbookHead(ctx, input.source);
  const blocks = selectSubtrees(page.blocks, new Set(input.blockIds));
  await verifyMovedContent(ctx, page, blocks);
  const moved = new Set(blocks.map(block => block.id));
  const child = parseTextbookPage({
    title: input.title, parentPageId: input.source.id, ...compact({ basis: page.basis, tags: page.tags }),
    blocks: blocks.map(block => (block.parentId !== null && !moved.has(block.parentId) ? { ...block, parentId: null } : block)),
  });
  return [
    revise(snapshot, {
      ...page, blocks: page.blocks.filter(block => !moved.has(block.id)),
      movedBlocks: [...(page.movedBlocks ?? []), ...blocks.map(block => ({ blockId: block.id, pageId: input.newId }))],
    }),
    { kind: 'create', id: input.newId, factType: textbookPageType, data: child, purpose: snapshot.purpose } satisfies FactWrite,
  ];
}

export const textbookConflictType = 'content.textbookConflict';

export function parseTextbookDraft(input: unknown) {
  const value = record(input);
  fields(value, 'id', 'draftId', 'base_rev', 'clientEditSeq', 'edits');
  const draft = parseTextbookRevision({ id: value.id, expectedRev: value.base_rev, clientEditSeq: value.clientEditSeq, edits: value.edits });
  const draftId = pageId(value.draftId);
  if (draftId === draft.id) throw new Error('教材草稿需要独立标识。');
  return { draftId, draft };
}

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

const rebuildTextbookDraft = async (ctx: TextbookReadContext, base: FactSnapshot, draft: TextbookRevision) =>
  applyTextbookRevision(ctx, await readCopy(ctx, base), draft, true);

export async function saveTextbookDraft(
  ctx: CommandContext, { draftId, draft }: ReturnType<typeof parseTextbookDraft>,
): Promise<readonly FactWrite[]> {
  const current = await ctx.read.fact(draft.id, { mode: 'following' });
  const currentPage = textbookPageFrom(current);
  const existing = await findFact(ctx.read, draftId);
  if (!existing && current.ref.rev === draft.expectedRev) {
    return [{ kind: 'correct', id: draft.id, expectedRev: draft.expectedRev, data: await applyTextbookRevision(ctx, currentPage, draft, false) }];
  }
  if (!hasPurpose(current.purpose, 'storage')) throw new Error('教材冲突稿要求当前页允许私人存储用途。');
  let headRev = current.ref.rev;
  if (existing) {
    if (existing.type !== textbookConflictType) throw new Error('教材草稿标识已被使用。');
    const saved = parseTextbookConflict(existing.value);
    if (saved.draft.id !== draft.id || saved.draft.expectedRev !== draft.expectedRev) throw new Error('教材草稿所属页或基版本不符。');
    if (draft.clientEditSeq <= saved.draft.clientEditSeq) throw new Error('教材草稿编辑序号已过时。');
    headRev = saved.headRev;
  }
  await rebuildTextbookDraft(ctx, await ctx.read.fact(draft.id, { mode: 'pinned', rev: draft.expectedRev }), draft);
  const data = parseTextbookConflict({ headRev, draft });
  return existing
    ? [{ kind: 'correct', id: draftId, expectedRev: existing.ref.rev, data }]
    : [{ kind: 'create', id: draftId, factType: textbookConflictType, data, purpose: ['storage'] }];
}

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

export function textbookPurposeCommand(type: string, use: 'teaching' | 'background-research') {
  return defineCommand({
    type,
    destructive: true,
    schema: {
      parse(input: unknown) {
        const value = record(input);
        fields(value, 'id', 'expectedRev', 'enabled');
        if (typeof value.enabled !== 'boolean') throw new Error('教材用途开关无效。');
        return { id: pageId(value.id), expectedRev: revision(value.expectedRev), enabled: value.enabled };
      },
    },
    async write(ctx, { id, expectedRev, enabled }): Promise<readonly FactWrite[]> {
      const current = await ctx.read.fact(id, { mode: 'following' });
      if (current.type !== textbookPageType) throw new Error('目标事实不是教材页。');
      if (current.ref.rev !== expectedRev) throw new Error(`Fact revision conflict: ${id}`);
      if (current.purpose.includes('all')) throw new Error('请先明确教材的其他用途。');
      if (current.purpose.includes(use) === enabled) return [];
      const purpose = enabled ? [...current.purpose, use] : current.purpose.filter(value => value !== use);
      return [{ kind: 'set_purpose', id, expectedRev, purpose: purpose.length ? purpose : ['storage'] }];
    },
  });
}

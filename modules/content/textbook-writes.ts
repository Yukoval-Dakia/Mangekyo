import { defineCommand, type CommandContext, type FactSnapshot, type FactWrite } from '@mangekyo/kernel';
import { fields, findFact, hasPurpose, list, pageId, record, revision } from './views/parse.ts';
import { applyTextbookRevision, parseTextbookRevision, type TextbookRevision } from './textbook-edits.ts';
import {
  checkTextbookBasis, parseTextbookPage, textbookPageFrom, textbookPageType, verifyTextbookBodyReference,
  type TextbookPage, type TextbookReadContext,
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

import { KernelCommandError, type CommandContext, type FactSnapshot, type FactWrite } from '@mangekyo/kernel';
import { compact, contentConflict, contentInvalid } from '../../views/parse.ts';
import { applyTextbookRevision } from '../../facts/textbook/revision.ts';
import type { TextbookRevision } from '../../views/textbook-edits.ts';
import {
  checkTextbookBasis, parseTextbookPage, textbookPageFrom, textbookPageType, verifyTextbookBodyReference, type TextbookPage,
} from '../../views/textbook-page.ts';
import type { parseTextbookHead, parseTextbookPurpose } from './input.ts';

export async function readTextbookHead(ctx: CommandContext, head: ReturnType<typeof parseTextbookHead>) {
  const snapshot = await ctx.read.fact(head.id, { mode: 'following' });
  if (snapshot.ref.rev !== head.expectedRev) {
    throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${head.id}`);
  }
  const page = textbookPageFrom(snapshot);
  if (page.archived) throw contentConflict('教材已归档。', 'page_archived');
  return { snapshot, page };
}

export function correctTextbookPage(snapshot: FactSnapshot, page: TextbookPage): FactWrite {
  return { kind: 'correct', id: snapshot.ref.id, expectedRev: snapshot.ref.rev, data: parseTextbookPage(page) };
}

export async function verifyMovedContent(ctx: CommandContext, page: TextbookPage, blocks = page.blocks) {
  await checkTextbookBasis(ctx.read, page.basis ?? []);
  for (const block of blocks) await verifyTextbookBodyReference(ctx, block.body);
}

export async function writeTextbookPurpose(
  ctx: CommandContext, { id, expectedRev, enabled }: ReturnType<typeof parseTextbookPurpose>,
  use: 'teaching' | 'background-research',
): Promise<readonly FactWrite[]> {
  const current = await ctx.read.fact(id, { mode: 'following' });
  if (current.type !== textbookPageType) throw contentConflict('目标事实不是教材页。', 'not_textbook_page');
  if (current.ref.rev !== expectedRev) {
    throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${id}`);
  }
  if (current.purpose.includes('all')) throw contentInvalid('请先明确教材的其他用途。');
  if (current.purpose.includes(use) === enabled) return [];
  const purpose = enabled ? [...current.purpose, use] : current.purpose.filter(value => value !== use);
  return [{ kind: 'set_purpose', id, expectedRev, purpose: purpose.length ? purpose : ['storage'] }];
}

export async function writeTextbookRevision(
  ctx: CommandContext,
  input: TextbookRevision,
  kind: 'correct' | 'revise',
): Promise<readonly FactWrite[]> {
  const current = await ctx.read.fact(input.id, { mode: 'following' });
  if (current.ref.rev !== input.expectedRev) {
    throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${input.id}`);
  }
  if (kind === 'revise' && input.edits.some(edit => edit.kind === 'learner_reflection_pin')) {
    throw contentInvalid('教材边注只能由本人确认。');
  }
  const { updateSource: _, ...body } = await applyTextbookRevision(ctx, textbookPageFrom(current), input, kind === 'revise');
  return [
    {
      kind,
      id: input.id,
      expectedRev: input.expectedRev,
      data: { ...body, updatedAt: new Date().toISOString(), ...compact({ updateSource: input.updateSource }) },
    },
  ];
}

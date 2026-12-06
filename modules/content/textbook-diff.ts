import { commandId, type CommandId, type LearnerId } from '@mangekyo/kernel';
import { contentStableId } from './views/knowledge-entity.ts';
import {
  groupTextbookEdits, parseTextbookRevision, previewTextbookRevision,
  textbookPositionAnchors, type TextbookRevision,
} from './textbook-edits.ts';
import {
  checkTextbookBasis, locateTextbookBlock, textbookPageFrom, verifyTextbookBodyReference, type TextbookReadContext,
} from './views/textbook-page.ts';
import { sameTextbookBlockPosition } from './textbook-undo.ts';

export const textbookDiffCommand = 'content.reviseTextbookPage';

/** Submit together in the host's learner transaction. Retries reuse the batch ID and inputs. */
export async function textbookDiffProposals(learner: LearnerId, batchId: CommandId, input: unknown) {
  commandId(batchId);
  const revision = parseTextbookRevision(input);
  return Promise.all(groupTextbookEdits(revision.edits).map(async edits => ({
    learner,
    id: commandId(await contentStableId(edits.length === 1 ? 'textbook-diff-item' : 'textbook-diff-group',
      learner, batchId, ...edits.map(edit => edit.blockId))),
    type: textbookDiffCommand,
    actor: 'companion' as const,
    purpose: 'teaching' as const,
    input: { ...revision, edits },
  })));
}

export function readTextbookDiffItem(input: unknown) {
  const revision = parseTextbookRevision(input);
  if (groupTextbookEdits(revision.edits).length !== 1) throw new Error('教材提议必须恰好包含一组相关差异。');
  return { revision, edit: revision.edits[0]! };
}

export async function previewTextbookDiffItem(ctx: TextbookReadContext, input: unknown) {
  const { revision } = readTextbookDiffItem(input);
  const base = textbookPageFrom(await ctx.read.fact(revision.id, { mode: 'pinned', rev: revision.expectedRev }));
  const head = await ctx.read.fact(revision.id, { mode: 'following' });
  const current = textbookPageFrom(head);
  await checkTextbookBasis(ctx.read, [...base.basis ?? [], ...revision.basis ?? []]);
  if (head.ref.rev !== revision.expectedRev) await checkTextbookBasis(ctx.read, current.basis ?? []);
  for (const edit of revision.edits) {
    const before = locateTextbookBlock(base.blocks, edit.blockId);
    if (before) await verifyTextbookBodyReference(ctx, before.block.body);
    if ('body' in edit) await verifyTextbookBodyReference(ctx, edit.body);
  }
  return previewTextbookRevision(ctx, revision, revision.edits.length > 1);
}

export function checkTargets(
  base: ReturnType<typeof textbookPageFrom>, current: ReturnType<typeof textbookPageFrom>,
  edits: TextbookRevision['edits'],
) {
  if (current.archived) throw new Error('教材已归档。');
  const inserted = new Set<string>();
  for (const edit of edits) {
    const before = base.blocks.find(block => block.id === edit.blockId);
    const after = current.blocks.find(block => block.id === edit.blockId);
    if (JSON.stringify(before) !== JSON.stringify(after) ||
        (edit.kind === 'move' && !sameTextbookBlockPosition(base, current, edit.blockId))) {
      throw new Error(`教材差异的目标已变更：${edit.blockId}`);
    }
    if ((edit.kind === 'insert' || edit.kind === 'insert_after') &&
        (current.retiredBlockIds?.includes(edit.blockId) || current.movedBlocks?.some(move => move.blockId === edit.blockId))) {
      throw new Error(`教材差异的目标已变更：${edit.blockId}`);
    }
    for (const id of textbookPositionAnchors(edit)) {
      if (inserted.has(id)) continue;
      const original = base.blocks.find(block => block.id === id);
      const latest = current.blocks.find(block => block.id === id);
      if (!original || !latest || original.parentId !== latest.parentId) {
        throw new Error(`教材差异的位置已变更：${id}`);
      }
    }
    if (edit.kind === 'insert' || edit.kind === 'insert_after') inserted.add(edit.blockId);
  }
}

export function rebaseTextbookProposal(
  base: ReturnType<typeof textbookPageFrom>,
  current: ReturnType<typeof textbookPageFrom>,
  currentRev: TextbookRevision['expectedRev'],
  revision: TextbookRevision,
): TextbookRevision {
  if (currentRev === revision.expectedRev) return revision;
  checkTargets(base, current, revision.edits);
  return { ...revision, expectedRev: currentRev };
}

export function filterRebasedPreviewItems(
  base: ReturnType<typeof textbookPageFrom>,
  current: ReturnType<typeof textbookPageFrom>,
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
        updated.set(edit.blockId, {
          edit, before: item.before, state: 'invalid',
          reason: error instanceof Error ? error.message : '教材已更新。',
        });
      }
    }
  }
  const next = items.map(item => updated.get(item.edit.blockId)!);
  return { items: next, rebaseable: next.some(item => item.state === 'ready') };
}

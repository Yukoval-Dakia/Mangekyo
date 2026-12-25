import {
  commandId, createCommandReadContext, factId, listFactIds, readRecordedCommand, stableId,
  type CommandHooks, type CommandReceipt, type Db, type DbTransaction, type FactId,
  type LearnerId, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { openTextbookConflict, textbookConflictType, type TextbookRevision } from '@mangekyo/module-content/views/textbook-edits';
import { textbookPageFrom, type TextbookReadContext } from '@mangekyo/module-content/views/textbook-page';
import { undoLearnerCommand } from '../core/decisions.ts';
import { RequestError, studioHost } from '../core/identity.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { assertTextbookUnheld } from './textbook-evolution.ts';

const type = 'content.saveTextbookDraft';

export function conflictCommand(learner: LearnerId, requestId: string, revision: TextbookRevision) {
  const { id, expectedRev: base_rev, clientEditSeq, edits } = revision;
  const draftId = factId(stableId('textbook-conflict', learner, id, requestId));
  return {
    id: commandId(draftId), learner, actor: 'learner' as const, type, purpose: 'storage',
    input: { id, draftId, base_rev, clientEditSeq, edits },
  };
}

export async function readConflicts(tx: ReadTransaction, read: TextbookReadContext['read'], id: FactId) {
  const held = await listMemoryHolds(tx);
  const page = textbookPageFrom(await read.fact(id, { mode: 'following' }));
  assertTextbookUnheld(held, id, page);
  const drafts = [];
  for (const draftId of await listFactIds(tx, {
    types: [textbookConflictType], purpose: 'storage', jsonField: [['draft', 'id'], id], order: 'changed_desc',
  })) {
    const { base, draft, original } = await openTextbookConflict({ learner: tx.learner, read }, draftId);
    assertTextbookUnheld(held, id, draft.page);
    const [edit] = draft.edits;
    if (base.id !== id || !edit || draft.edits.length !== 1) continue;
    drafts.push({ conflictId: draftId, base: base.rev, seq: draft.clientEditSeq, edit, original });
  }
  return { id, drafts };
}

/** Undo only this learner's single conflict creation, never a page write or an unrelated command. */
export async function closeConflict(
  db: Db, hooks: CommandHooks, tx: DbTransaction, page: FactId, id: FactId, merge?: TextbookRevision,
) {
  const key = commandId(id);
  const creation = await readRecordedCommand(tx, key);
  const wrote = (creation?.receipt as CommandReceipt | undefined)?.wrote;
  const stale = () => new RequestError(409, '冲突稿已变化，请重新打开教材核对。');
  if (creation?.type !== type || wrote?.length !== 1 || wrote[0]?.id !== id || wrote[0].rev !== 1) throw stale();
  const read = createCommandReadContext(tx, 'storage');
  const current = textbookPageFrom(await read.fact(page, { mode: 'following' }));
  const held = await listMemoryHolds(tx);
  assertTextbookUnheld(held, page, current);
  if (creation.state === 'undone' && !merge && (creation.input as { input: { id: string } }).input.id === page) return;
  if (creation.state !== 'done') throw stale();
  const { base, draft } = await openTextbookConflict({ learner: tx.learner, read }, id);
  if (base.id !== page || (merge && (merge.edits.length !== 1 || merge.edits[0]?.blockId !== draft.edits[0]?.blockId)))
    throw stale();
  assertTextbookUnheld(held, page, draft.page);
  const host = studioHost(db, { learner: tx.learner });
  await undoLearnerCommand(host.boundDb(tx), key, ['resolve-textbook-conflict', page], { learner: tx.learner, hooks });
}

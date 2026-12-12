import { commandId, isJson, type CommandId, type CommandReceipt, type FactId, type Json, type LearnerId, type ReadContext, type Revision } from '@mangekyo/kernel';
import { bindGroupUndoJournal, nestedCommandInput, type UndoJournal } from '@mangekyo/module-content/views/textbook-undo-journal';
import { isPlainObject, jsonDeepEqual } from '@mangekyo/module-content/views/parse';
import { changesTextbookPosition, groupTextbookEdits, parseTextbookRevision, type TextbookRevision } from '@mangekyo/module-content/views/textbook-edits';
import { textbookPageFrom, type TextbookReadContext } from '@mangekyo/module-content/views/textbook-page';

const undoWrite = 'content.undoTextbookWrite';
const missingUndoMsg = '找不到可撤回的教材变更。';
const badAdoptMsg = '教材采纳记录无效。';

type TextbookUndoScope = UndoJournal & {
  readonly read: TextbookReadContext['read'];
  readonly send: (request: {
    learner: LearnerId; id: CommandId; purpose: 'storage'; input: Json; type: typeof undoWrite; actor: 'learner';
  },
  bindRead?: (read: ReadContext) => ReadContext) => Promise<CommandReceipt>;
};

function writtenTextbookPage(receipt: CommandReceipt, learner: LearnerId, page: FactId) {
  const [ref] = receipt.wrote;
  if (receipt.state !== 'done' || receipt.wrote.length !== 1 || ref?.learner !== learner || ref.id !== page) throw new Error(missingUndoMsg);
  return ref;
}

async function undoCommandId(token: CommandId) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(['undo-textbook-write', token]))));
  return commandId(Array.from(digest.subarray(0, 13), byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase());
}

export async function undoTextbookReceipt(scope: TextbookUndoScope, {
  learner, page, token, decisionId, storageProposalId,
}: {
  learner: LearnerId; page: FactId; token: CommandId;
  decisionId: (learner: LearnerId, page: FactId, proposalId: CommandId) => Promise<CommandId>;
  storageProposalId: (learner: LearnerId, page: FactId, confirmationId: CommandId) => Promise<CommandId>;
}) {
  const { read, recorded, send } = scope;
  const original = await recorded(token);
  const envelope = isPlainObject(original?.input) ? original.input : undefined;
  const change = nestedCommandInput(original);
  const receipt = original?.receipt as CommandReceipt | undefined;
  if (original?.state !== 'done' || receipt?.commandId !== token || !change) throw new Error(missingUndoMsg);
  const applied = writtenTextbookPage(receipt, learner, page);
  let revision: TextbookRevision | undefined;
  let confirmedGroup = false;
  if (original.type === 'content.reviseTextbookPage' && envelope?.actor === 'learner' &&
      envelope.purpose === 'storage' && typeof change.proposalId === 'string') {
    const proposalId = commandId(change.proposalId);
    const proposal = await recorded(proposalId);
    const source = isPlainObject(proposal?.input) ? proposal.input : undefined;
    if (proposal?.type !== original.type || proposal.state !== 'proposed' || source?.actor !== 'companion' ||
        token !== await decisionId(learner, page, proposalId)) throw new Error(badAdoptMsg);
    const proposed = parseTextbookRevision(source.input);
    if (Array.isArray(change.selection) && change.selection.length > 0 && change.selection.every(v => typeof v === 'string')) {
      const selected = new Set(change.selection);
      const edits = proposed.edits.filter(edit => selected.has(edit.blockId));
      if (proposed.id !== page || source.purpose !== 'teaching' || edits.length !== change.selection.length) throw new Error(badAdoptMsg);
      revision = { ...proposed, edits };
    } else {
      const selection = isPlainObject(change.selection) ? change.selection : undefined;
      if (selection?.page !== page || selection.action !== 'accept') throw new Error(badAdoptMsg);
      confirmedGroup = typeof selection.confirmationId === 'string' && source.purpose === 'storage' &&
        proposalId === await storageProposalId(learner, page, commandId(selection.confirmationId));
      if (proposed.id !== page || (confirmedGroup ? proposed.edits.length < 2
        : source.purpose !== 'teaching' || groupTextbookEdits(proposed.edits).length !== 1)) throw new Error(badAdoptMsg);
      revision = proposed;
    }
  } else if (envelope?.actor !== 'companion' || change.id !== page ||
      !((original.type === 'content.createTextbookPage' && applied.rev === 1) ||
        (original.type === 'content.reviseTextbookDraft' && change.expectedRev === applied.rev - 1))) {
    throw new Error(missingUndoMsg);
  }

  const id = await undoCommandId(token);
  const priorRev = applied.rev === 1 ? null : (applied.rev - 1) as Revision;
  let bindRead: ((read: ReadContext) => ReadContext) | undefined;
  let input: Json = { id: page, expectedRev: applied.rev, priorRev };
  const previousUndo = await recorded(id);
  if (previousUndo) {
    const stored = nestedCommandInput(previousUndo);
    if (previousUndo.type !== undoWrite || stored?.id !== page || !isJson(stored)) throw new Error('教材撤回记录无效。');
    input = stored;
  } else if (revision && priorRev !== null) {
    const head = await read.fact(page, { mode: 'following' });
    if (head.ref.rev > applied.rev) {
      const { edits } = revision;
      const blockIds = edits.map(edit => edit.blockId);
      const before = textbookPageFrom(await read.fact(page, { mode: 'pinned', rev: priorRev }));
      const saved = textbookPageFrom(await read.fact(page, { mode: 'pinned', rev: applied.rev }));
      const basisChanged = !jsonDeepEqual(before.basis, saved.basis);
      if (basisChanged) {
        const groupBasis = confirmedGroup || (edits.length > 1 && !!revision.basis?.length);
        if (!groupBasis || !scope.revisionCommands) throw new Error('教材差异的依据已合入后续版本。');
        bindRead = bindGroupUndoJournal({
          learner, id: page, expectedRev: head.ref.rev, appliedRev: applied.rev, blockIds, ...(confirmedGroup ? {} : { revision }),
        }, { recorded, revisionCommands: scope.revisionCommands.bind(scope) });
      }
      input = {
        id: page, expectedRev: head.ref.rev, priorRev, appliedRev: applied.rev, blockIds,
        ...(bindRead ? { pruneGroupBasis: true } : {}),
        moveBlockIds: edits.filter(changesTextbookPosition).map(edit => edit.blockId),
      };
    }
  }
  const result = await send({ learner, id, type: undoWrite, actor: 'learner', purpose: 'storage', input }, bindRead);
  return { status: priorRev === null ? 'withdrawn' as const : 'reverted' as const, ref: writtenTextbookPage(result, learner, page) };
}

import {
  commandId, isJson, stableId, type CommandId, type CommandReceipt, type FactId, type Json, type LearnerId, type ReadContext, type Revision,
} from '@mangekyo/kernel';
import { bindGroupUndoJournal, nestedCommandInput, type UndoJournal } from '@mangekyo/module-content/views/textbook-undo-journal';
import { isPlainObject, jsonDeepEqual } from '@mangekyo/module-content/views/parse';
import { changesTextbookPosition, groupTextbookEdits, parseTextbookRevision } from '@mangekyo/module-content/views/textbook-edits';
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

type UndoRequest = {
  learner: LearnerId; page: FactId; token: CommandId;
  decisionId: (learner: LearnerId, page: FactId, proposalId: CommandId) => Promise<CommandId>;
  storageProposalId: (learner: LearnerId, page: FactId, confirmationId: CommandId) => Promise<CommandId>;
};

async function readAdoption(
  recorded: UndoJournal['recorded'], { learner, page, token, decisionId, storageProposalId }: UndoRequest,
  proposalId: CommandId, selection: unknown,
) {
  const proposal = await recorded(proposalId);
  const source = proposal?.input;
  if (proposal?.type !== 'content.reviseTextbookPage' || proposal.state !== 'proposed' || !isPlainObject(source) ||
      source.actor !== 'companion' || token !== await decisionId(learner, page, proposalId)) throw new Error(badAdoptMsg);
  const revision = parseTextbookRevision(source.input);
  if (Array.isArray(selection) && selection.length > 0 && selection.every(v => typeof v === 'string')) {
    const selected = new Set(selection);
    const edits = revision.edits.filter(edit => selected.has(edit.blockId));
    if (revision.id !== page || source.purpose !== 'teaching' || edits.length !== selection.length) throw new Error(badAdoptMsg);
    return { revision: { ...revision, edits }, confirmedGroup: false };
  }
  if (!isPlainObject(selection) || selection.page !== page || selection.action !== 'accept') throw new Error(badAdoptMsg);
  const confirmedGroup = typeof selection.confirmationId === 'string' && source.purpose === 'storage' &&
    proposalId === await storageProposalId(learner, page, commandId(selection.confirmationId));
  if (revision.id !== page || (confirmedGroup ? revision.edits.length < 2
    : source.purpose !== 'teaching' || groupTextbookEdits(revision.edits).length !== 1)) throw new Error(badAdoptMsg);
  return { revision, confirmedGroup };
}

async function readUndoSource(recorded: UndoJournal['recorded'], request: UndoRequest) {
  const { learner, page, token } = request;
  const original = await recorded(token);
  const envelope = isPlainObject(original?.input) ? original.input : undefined;
  const change = nestedCommandInput(original);
  const receipt = original?.receipt as CommandReceipt | undefined;
  if (original?.state !== 'done' || receipt?.commandId !== token || !change) throw new Error(missingUndoMsg);
  const { rev: appliedRev } = writtenTextbookPage(receipt, learner, page);
  if (original.type === 'content.reviseTextbookPage' && envelope?.actor === 'learner' &&
      envelope.purpose === 'storage' && typeof change.proposalId === 'string') {
    return { appliedRev, adoption: await readAdoption(recorded, request, commandId(change.proposalId), change.selection) };
  }
  if (envelope?.actor !== 'companion' || change.id !== page ||
      !((original.type === 'content.createTextbookPage' && appliedRev === 1) ||
        (original.type === 'content.reviseTextbookDraft' && change.expectedRev === appliedRev - 1))) throw new Error(missingUndoMsg);
  return { appliedRev };
}

export async function undoTextbookReceipt(scope: TextbookUndoScope, request: UndoRequest) {
  const { read, recorded, send } = scope;
  const { learner, page, token } = request;
  const { appliedRev, adoption } = await readUndoSource(recorded, request);
  const id = commandId(stableId('undo-textbook-write', token));
  const priorRev = appliedRev === 1 ? null : (appliedRev - 1) as Revision;
  async function sendUndo(input: Json, bindRead?: (read: ReadContext) => ReadContext) {
    const result = await send({ learner, id, type: undoWrite, actor: 'learner', purpose: 'storage', input }, bindRead);
    return { status: priorRev === null ? 'withdrawn' as const : 'reverted' as const, ref: writtenTextbookPage(result, learner, page) };
  }
  const previousUndo = await recorded(id);
  if (previousUndo) {
    const stored = nestedCommandInput(previousUndo);
    if (previousUndo.type !== undoWrite || stored?.id !== page || !isJson(stored)) throw new Error('教材撤回记录无效。');
    return sendUndo(stored);
  }
  const direct = { id: page, expectedRev: appliedRev, priorRev };
  if (!adoption || priorRev === null) return sendUndo(direct);
  const { rev: expectedRev } = (await read.fact(page, { mode: 'following' })).ref;
  if (!(expectedRev > appliedRev)) return sendUndo(direct);

  const { revision, confirmedGroup } = adoption;
  const { edits } = revision;
  const blockIds = edits.map(edit => edit.blockId);
  const before = textbookPageFrom(await read.fact(page, { mode: 'pinned', rev: priorRev }));
  const saved = textbookPageFrom(await read.fact(page, { mode: 'pinned', rev: appliedRev }));
  const input = { id: page, expectedRev, priorRev, appliedRev, blockIds };
  const moveBlockIds = edits.filter(changesTextbookPosition).map(edit => edit.blockId);
  if (jsonDeepEqual(before.basis, saved.basis)) return sendUndo({ ...input, moveBlockIds });
  const groupBasis = confirmedGroup || (edits.length > 1 && !!revision.basis?.length);
  if (!groupBasis || !scope.revisionCommands) throw new Error('教材差异的依据已合入后续版本。');
  const bindRead = bindGroupUndoJournal({
    learner, id: page, expectedRev, appliedRev, blockIds, ...(confirmedGroup ? {} : { revision }),
  }, { recorded, revisionCommands: scope.revisionCommands.bind(scope) });
  return sendUndo({ ...input, pruneGroupBasis: true, moveBlockIds }, bindRead);
}

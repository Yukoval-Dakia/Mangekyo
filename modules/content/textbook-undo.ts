import {
  commandId, isJson, type CommandContext, type Json, type CommandId, type CommandReceipt, type FactId, type FactRef, type FactWrite,
  type LearnerId, type ReadContext, type Revision,
} from '@mangekyo/kernel';
import { assetBodyReference } from './views/asset-contract.ts';
import { isPlainObject, jsonDeepEqual } from './views/parse.ts';
import {
  applyTextbookEdit, changesTextbookPosition, groupTextbookEdits, parseTextbookRevision, sameTextbookBlockPosition,
  type TextbookRevision,
} from './textbook-edits.ts';
import {
  checkTextbookBasis, mergeTextbookBasis, parseTextbookPage, textbookPageFrom, verifyTextbookBodyReference,
  type TextbookBasis, type TextbookBlock, type TextbookPage, type TextbookReadContext,
} from './views/textbook-page.ts';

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

function checkUndoHead(page: TextbookPage, applied: TextbookPage, blockIds: readonly string[], moveBlockIds: readonly string[]) {
  const blocks = new Map(page.blocks.map(block => [block.id, block]));
  for (const id of blockIds) {
    if (!jsonDeepEqual(blocks.get(id), applied.blocks.find(block => block.id === id)) || page.movedBlocks?.some(move => move.blockId === id)) {
      throw new Error(`教材块自采纳后已变更：${id}`);
    }
  }
  for (const id of moveBlockIds) if (!sameTextbookBlockPosition(applied, page, id)) throw new Error(`教材块位置自采纳后已变更：${id}`);
}

export async function undoTextbookWrite(ctx: CommandContext, {
  id, expectedRev, priorRev, appliedRev = expectedRev, blockIds, moveBlockIds = [], pruneGroupBasis = false,
}: {
  id: FactId; expectedRev: Revision; priorRev: Revision | null; appliedRev?: Revision;
  blockIds?: readonly string[]; moveBlockIds?: readonly string[]; pruneGroupBasis?: boolean;
}): Promise<readonly FactWrite[]> {
  const snapshot = await ctx.read.fact(id, { mode: 'following' });
  if (snapshot.ref.rev !== expectedRev) throw new Error(`Fact revision conflict: ${id}`);
  const page = textbookPageFrom(snapshot);
  const unarchiving = page.archived === true && !blockIds && priorRev !== null && appliedRev === expectedRev &&
    !page.mergedInto && !page.movedBlocks?.length;
  if (page.archived && !unarchiving) throw new Error('教材已归档。');
  if (pruneGroupBasis && (!blockIds || appliedRev >= expectedRev)) throw new Error('教材来源撤回版本无效。');
  if (priorRev === null && expectedRev === 1 && appliedRev === expectedRev && !blockIds) {
    if (page.parentPageId && textbookPageFrom(await ctx.read.fact(page.parentPageId, { mode: 'following' })).movedBlocks?.some(move => move.pageId === id)) {
      throw new Error('教材拆分页不能单独撤回。');
    }
    return [{ kind: 'retract', id, expectedRev }];
  }
  if (priorRev === null || priorRev !== appliedRev - 1 || appliedRev > expectedRev || (appliedRev !== expectedRev && !blockIds)) {
    throw new Error('教材撤回版本无效。');
  }
  const previous = textbookPageFrom(await ctx.read.fact(id, { mode: 'pinned', rev: priorRev }));
  if (unarchiving && previous.archived) throw new Error('教材已归档。');
  const applied = appliedRev === expectedRev ? page : textbookPageFrom(await ctx.read.fact(id, { mode: 'pinned', rev: appliedRev }));
  if (!jsonDeepEqual(applied.movedBlocks, previous.movedBlocks) || !jsonDeepEqual(applied.mergedFrom, previous.mergedFrom)) {
    throw new Error('教材跨页移动不能单独撤回。');
  }
  if (blockIds) for (let rev = appliedRev + 1; rev <= expectedRev; rev++) {
    checkUndoHead(rev === expectedRev ? page : textbookPageFrom(await ctx.read.fact(id, { mode: 'pinned', rev: rev as Revision })), applied, blockIds, moveBlockIds);
  }
  let restored = blockIds ? restoreSelectedBlocks(page, previous, blockIds, moveBlockIds) : previous;
  if (pruneGroupBasis && blockIds) restored = await pruneTextbookGroupBasis(ctx.read, snapshot.ref, previous, applied, restored, appliedRev, blockIds);
  await checkTextbookBasis(ctx.read, restored.basis ?? []);
  const active = new Set(restored.blocks.map(block => block.id));
  const retiredBlockIds = [...new Set([
    ...(restored.retiredBlockIds ?? []), ...(page.retiredBlockIds ?? []), ...page.blocks.map(block => block.id),
  ])].filter(blockId => !active.has(blockId));
  for (const block of restored.blocks) if (!blockIds || blockIds.includes(block.id)) await verifyTextbookBodyReference(ctx, block.body);
  return [{ kind: 'correct', id, expectedRev: snapshot.ref.rev, data: parseTextbookPage({ ...restored, retiredBlockIds }) }];
}

const unverifiedDependencies = '无法核对后续教材修订的来源依赖。';
export type UndoJournal = {
  readonly recorded: (id: CommandId) => Promise<{ type: string; state: CommandReceipt['state']; input: unknown; receipt: unknown } | undefined>;
  readonly revisionCommands?: (page: FactId, after: Revision, through: Revision) => Promise<readonly CommandId[]>;
};
type GroupUndo = {
  readonly learner: LearnerId; readonly id: FactId; readonly expectedRev: Revision; readonly appliedRev: Revision;
  readonly blockIds: readonly string[]; readonly revision?: TextbookRevision;
};
const journals = new WeakMap<ReadContext, { readonly group: GroupUndo; readonly journal: UndoJournal }>();
const basisKey = ({ id, rev }: Pick<TextbookBasis, 'id' | 'rev'>) => `${id}:${rev}`;
export const nestedCommandInput = (entry: { readonly input: unknown } | undefined) =>
  isPlainObject(entry?.input) && isPlainObject(entry.input.input) ? entry.input.input : undefined;

/** The binder travels through the trusted command invocation, never through the command payload. */
export const bindGroupUndoJournal = (group: GroupUndo, journal: UndoJournal) => (read: ReadContext): ReadContext => {
  const scopedRead = { fact: read.fact.bind(read), slot: read.slot.bind(read), range: read.range.bind(read) };
  journals.set(scopedRead, { group, journal });
  return scopedRead;
};

async function exclusiveGroupBasis(
  scope: UndoJournal, before: TextbookPage, applied: TextbookPage, current: TextbookPage,
  { learner, id: page, rev: expectedRev }: FactRef, appliedRev: Revision,
) {
  const prior = new Set(before.basis?.map(basisKey));
  const candidates = (applied.basis ?? []).filter(entry => !prior.has(basisKey(entry)));
  if (!candidates.length) return [];
  const retained = new Set(current.blocks.map(({ body }) => assetBodyReference(body)).filter(ref => ref !== null).map(ref => basisKey(ref.fact)));
  const commands = await scope.revisionCommands?.(page, appliedRev, expectedRev);
  if (commands?.length !== expectedRev - appliedRev) throw new Error(unverifiedDependencies);
  for (const [offset, commandIdAtRev] of commands.entries()) {
    const write = await scope.recorded(commandIdAtRev);
    const input = nestedCommandInput(write);
    const receipt = write?.receipt as CommandReceipt | undefined;
    if (write?.state !== 'done' || !input || receipt?.commandId !== commandIdAtRev ||
        !receipt.wrote.some(ref => ref.learner === learner && ref.id === page && ref.rev === appliedRev + offset + 1)) {
      throw new Error(unverifiedDependencies);
    }
    if (write.type === 'content.reviseTextbookPage' || write.type === 'content.reviseTextbookDraft') {
      let revInput = input;
      if (typeof input.proposalId === 'string') {
        const source = await scope.recorded(commandId(input.proposalId));
        const proposed = nestedCommandInput(source);
        if (!proposed || source?.type !== write.type || source.state !== 'proposed') throw new Error(unverifiedDependencies);
        revInput = proposed;
      }
      const { basis, id } = parseTextbookRevision(revInput);
      if (id !== page) throw new Error(unverifiedDependencies);
      for (const entry of basis ?? []) retained.add(basisKey(entry));
    } else if (write.type === 'content.saveTextbookDraft' || write.type === 'content.setTextbookTeaching' || write.type === 'content.setTextbookResearch') {
      if (input.id !== page) throw new Error(unverifiedDependencies);
    } else throw new Error(unverifiedDependencies);
  }
  return candidates.map(basisKey).filter(k => !retained.has(k));
}

function verifyStorageInsertion(previous: TextbookPage, applied: TextbookPage, blockIds: readonly string[]) {
  const before = new Set(previous.blocks.map(block => block.id));
  const { blocks: previousBlocks, basis: previousBasis, ...previousMeta } = previous;
  const { blocks: appliedBlocks, basis: appliedBasis, ...appliedMeta } = applied;
  const inserted = appliedBlocks.filter(block => !before.has(block.id));
  const appliedSources = new Map((appliedBasis ?? []).map(entry => [basisKey(entry), entry]));
  if (inserted.length < 2 || inserted.length !== blockIds.length || inserted.some(block => !blockIds.includes(block.id)) ||
      !jsonDeepEqual(appliedBlocks.filter(block => before.has(block.id)), previousBlocks) || !jsonDeepEqual(appliedMeta, previousMeta) ||
      previousBasis?.some(entry => !jsonDeepEqual(appliedSources.get(basisKey(entry)), entry))) {
    throw new Error('只有完整撤回教材插入组才能移除其来源。');
  }
}

export async function pruneTextbookGroupBasis(
  read: ReadContext, snapshot: FactRef, previous: TextbookPage, applied: TextbookPage,
  restored: TextbookPage, appliedRev: Revision, blockIds: readonly string[],
): Promise<TextbookPage> {
  const bound = journals.get(read);
  if (!bound || bound.group.learner !== snapshot.learner || bound.group.id !== snapshot.id ||
      bound.group.expectedRev !== snapshot.rev || bound.group.appliedRev !== appliedRev || !jsonDeepEqual(bound.group.blockIds, blockIds)) {
    throw new Error(unverifiedDependencies);
  }
  const { revision } = bound.group;
  if (revision?.basis) {
    const expected = revision.edits.reduce(applyTextbookEdit, previous);
    if (!jsonDeepEqual(parseTextbookPage({ ...expected, basis: mergeTextbookBasis(previous.basis, revision.basis) }), applied)) {
      throw new Error(unverifiedDependencies);
    }
  } else verifyStorageInsertion(previous, applied, blockIds);
  const remove = new Set(await exclusiveGroupBasis(bound.journal, previous, applied, restored, snapshot, appliedRev));
  if (!remove.size) return restored;
  const { basis, ...rest } = restored;
  const retainedBasis = basis?.filter(entry => !remove.has(basisKey(entry)));
  return retainedBasis?.length ? { ...rest, basis: retainedBasis } : rest;
}

const undoWrite = 'content.undoTextbookWrite';
const missingUndoMsg = '找不到可撤回的教材变更。';
const badAdoptMsg = '教材采纳记录无效。';

export type TextbookUndoScope = UndoJournal & {
  readonly read: TextbookReadContext['read'];
  readonly send: (request: {
    learner: LearnerId; id: CommandId; purpose: 'storage'; input: Json;
  } & ({ type: typeof undoWrite; actor: 'learner' } | { type: 'content.reviseTextbookPage'; actor: 'companion' }),
  bindRead?: (read: ReadContext) => ReadContext) => Promise<CommandReceipt>;
};

export function writtenTextbookPage(receipt: CommandReceipt, learner: LearnerId, page: FactId) {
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
      const pruneGroupBasis = basisChanged && Boolean(scope.revisionCommands) && (confirmedGroup || (edits.length > 1 && !!revision.basis?.length));
      if (pruneGroupBasis) {
        bindRead = bindGroupUndoJournal({
          learner, id: page, expectedRev: head.ref.rev, appliedRev: applied.rev, blockIds, ...(confirmedGroup ? {} : { revision }),
        }, scope);
      } else if (basisChanged) throw new Error('教材差异的依据已合入后续版本。');
      input = {
        id: page, expectedRev: head.ref.rev, priorRev, appliedRev: applied.rev, blockIds,
        ...(pruneGroupBasis ? { pruneGroupBasis: true } : {}),
        moveBlockIds: edits.filter(changesTextbookPosition).map(edit => edit.blockId),
      };
    }
  }
  const result = await send({ learner, id, type: undoWrite, actor: 'learner', purpose: 'storage', input }, bindRead);
  return { status: priorRev === null ? 'withdrawn' as const : 'reverted' as const, ref: writtenTextbookPage(result, learner, page) };
}

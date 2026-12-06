import { commandId, type CommandId, type CommandReceipt, type FactId, type FactRef, type LearnerId, type ReadContext, type Revision } from '@mangekyo/kernel';
import { assetBodyReference } from './views/asset-contract.ts';
import { isPlainObject, jsonDeepEqual } from './views/parse.ts';
import { applyTextbookEdit, parseTextbookRevision, type TextbookRevision } from './textbook-edits.ts';
import { mergeTextbookBasis, parseTextbookPage, type TextbookBasis, type TextbookPage } from './views/textbook-page.ts';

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
  const retained = new Set<string>();
  for (const { body } of current.blocks) {
    const ref = assetBodyReference(body);
    if (ref) retained.add(basisKey(ref.fact));
  }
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
    } else {
      throw new Error(unverifiedDependencies);
    }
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
  } else {
    verifyStorageInsertion(previous, applied, blockIds);
  }
  const remove = new Set(await exclusiveGroupBasis(bound.journal, previous, applied, restored, snapshot, appliedRev));
  if (!remove.size) return restored;
  const { basis, ...rest } = restored;
  const retainedBasis = basis?.filter(entry => !remove.has(basisKey(entry)));
  return retainedBasis?.length ? { ...rest, basis: retainedBasis } : rest;
}
